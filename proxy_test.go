package proxy_test

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/require"

	"github.com/themakers/proxy"
)

const token = "secret-token"

// fakeWorker speaks the tunnel side of PROTOCOL.md over local targets, on any
// path. Targets in forbidden are refused as the platform refuses addresses no
// egress reaches.
type fakeWorker struct {
	server    *httptest.Server
	forbidden map[string]bool
	// answer as the platform does on its own errors: no WebSocket
	platformError atomic.Bool

	mu      sync.Mutex
	tunnels []string
}

func newFakeWorker(t *testing.T, forbidden ...string) *fakeWorker {
	t.Helper()
	worker := &fakeWorker{forbidden: map[string]bool{}}
	for _, target := range forbidden {
		worker.forbidden[target] = true
	}
	worker.server = httptest.NewServer(http.HandlerFunc(worker.tunnel))
	t.Cleanup(worker.server.Close)
	return worker
}

func (worker *fakeWorker) tunnel(resp http.ResponseWriter, req *http.Request) {
	if worker.platformError.Load() {
		resp.WriteHeader(http.StatusServiceUnavailable)
		return
	}

	conn, err := websocket.Accept(resp, req, nil)
	if err != nil {
		return
	}
	ctx := req.Context()
	target := req.Header.Get(proxy.TargetHeader)
	worker.mu.Lock()
	worker.tunnels = append(worker.tunnels, req.URL.Path+" "+target)
	worker.mu.Unlock()

	refuse := func(code string) {
		_ = conn.Write(ctx, websocket.MessageText, []byte(code))
		_ = conn.Close(websocket.StatusPolicyViolation, code)
	}
	if req.Header.Get(proxy.TokenHeader) != token {
		refuse("client_not_allowed")
	} else if worker.forbidden[target] {
		refuse("target_forbidden")
	} else if tcp, err := net.Dial("tcp", target); err != nil {
		refuse("connect_failed")
	} else {
		defer tcp.Close()
		_ = conn.Write(ctx, websocket.MessageText, []byte("ok"))
		stream := websocket.NetConn(context.WithoutCancel(ctx), conn, websocket.MessageBinary)
		go func() {
			_, _ = io.Copy(tcp, stream)
			_ = tcp.Close()
		}()
		_, _ = io.Copy(stream, tcp)
		_ = conn.Close(websocket.StatusNormalClosure, "")
	}
}

func (worker *fakeWorker) calls() []string {
	worker.mu.Lock()
	defer worker.mu.Unlock()
	return append([]string(nil), worker.tunnels...)
}

func newClient(t *testing.T, worker *fakeWorker, path string, opts proxy.Options) *proxy.Client {
	t.Helper()
	opts.URL = worker.server.URL + path
	if opts.Token == "" {
		opts.Token = token
	}
	client, err := proxy.New(opts)
	require.NoError(t, err)
	t.Cleanup(client.CloseIdleConnections)
	return client
}

// echoes the request body, prefixed with the method
func echoHandler(resp http.ResponseWriter, req *http.Request) {
	body, _ := io.ReadAll(req.Body)
	_, _ = resp.Write(append([]byte(req.Method+" "), body...))
}

func TestTunnelCarriesHTTPSEndToEnd(t *testing.T) {
	t.Parallel()

	target := httptest.NewTLSServer(http.HandlerFunc(echoHandler))
	defer target.Close()
	roots := x509.NewCertPool()
	roots.AddCert(target.Certificate())

	worker := newFakeWorker(t)
	// the deployment's address may carry any path
	client := newClient(t, worker, "/egress", proxy.Options{TLSClientConfig: &tls.Config{RootCAs: roots}})
	response, err := (&http.Client{Transport: client}).Post(target.URL, "text/plain", strings.NewReader("hello"))
	require.NoError(t, err)
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	require.NoError(t, err)

	require.Equal(t, "POST hello", string(body))
	require.Equal(t, []string{"/egress " + target.Listener.Addr().String()}, worker.calls())
}

func TestTunnelVerifiesTargetCertificate(t *testing.T) {
	t.Parallel()

	target := httptest.NewTLSServer(http.HandlerFunc(echoHandler))
	defer target.Close()

	client := newClient(t, newFakeWorker(t), "", proxy.Options{})
	_, err := (&http.Client{Transport: client}).Get(target.URL)

	var unknownAuthority x509.UnknownAuthorityError
	require.ErrorAs(t, err, &unknownAuthority)
}

func TestDialContextCarriesTCP(t *testing.T) {
	t.Parallel()

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer listener.Close()
	go func() {
		if conn, err := listener.Accept(); err == nil {
			_, _ = io.Copy(conn, conn)
			_ = conn.Close()
		}
	}()

	client := newClient(t, newFakeWorker(t), "", proxy.Options{})
	conn, err := client.DialContext(context.Background(), "tcp", listener.Addr().String())
	require.NoError(t, err)
	defer conn.Close()

	_, err = conn.Write([]byte("ping"))
	require.NoError(t, err)
	reply := make([]byte, 4)
	_, err = io.ReadFull(conn, reply)
	require.NoError(t, err)
	require.Equal(t, "ping", string(reply))
}

func TestRefusalsAreErrors(t *testing.T) {
	t.Parallel()

	worker := newFakeWorker(t, "203.0.113.1:443")
	stranger := newClient(t, worker, "", proxy.Options{Token: "wrong"})
	member := newClient(t, worker, "", proxy.Options{})

	var proxyErr proxy.Error
	_, err := stranger.DialContext(context.Background(), "tcp", "127.0.0.1:1")
	require.ErrorAs(t, err, &proxyErr)
	require.Equal(t, "client_not_allowed", proxyErr.Code)

	_, err = member.DialContext(context.Background(), "tcp", "203.0.113.1:443")
	require.ErrorAs(t, err, &proxyErr)
	require.Equal(t, "target_forbidden", proxyErr.Code)

	// through http.Client the refusal stays an Error
	_, err = (&http.Client{Transport: member}).Get("https://203.0.113.1/")
	require.ErrorAs(t, err, &proxyErr)
	require.Equal(t, "target_forbidden", proxyErr.Code)

	_, err = member.DialContext(context.Background(), "udp", "127.0.0.1:1")
	require.Error(t, err)

	worker.platformError.Store(true)
	_, err = member.DialContext(context.Background(), "tcp", "127.0.0.1:1")
	require.ErrorAs(t, err, &proxyErr)
	require.Equal(t, proxy.CodeTunnelUnavailable, proxyErr.Code)
}

func TestRejectedRequestsCloseTheirBody(t *testing.T) {
	t.Parallel()

	client := newClient(t, newFakeWorker(t), "", proxy.Options{})
	body := &trackedBody{Reader: strings.NewReader("x")}
	req, err := http.NewRequest(http.MethodPost, "ftp://example.com/file", body)
	require.NoError(t, err)

	_, err = client.RoundTrip(req)
	require.Error(t, err)
	require.True(t, body.closed)
}

func TestNewRejectsInvalidURL(t *testing.T) {
	t.Parallel()

	for _, address := range []string{"proxy.example.com", "ftp://proxy.example.com", "://"} {
		_, err := proxy.New(proxy.Options{URL: address})
		require.Error(t, err, address)
	}
}

func TestDialContextHonorsCancellation(t *testing.T) {
	t.Parallel()

	client := newClient(t, newFakeWorker(t), "", proxy.Options{})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	_, err := client.DialContext(ctx, "tcp", "127.0.0.1:1")
	require.ErrorIs(t, err, context.Canceled)
}

type trackedBody struct {
	io.Reader
	closed bool
}

func (body *trackedBody) Close() error {
	body.closed = true
	return nil
}
