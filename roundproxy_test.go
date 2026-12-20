package roundproxy_test

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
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

	"github.com/themakers/roundproxy"
)

const token = "secret-token"

// fakeWorker speaks PROTOCOL.md over local targets. Targets in forbidden are
// refused by the tunnel as the platform refuses Cloudflare's addresses.
type fakeWorker struct {
	server    *httptest.Server
	forbidden map[string]bool
	// a response without roundproxy headers, as from the platform itself
	platformError atomic.Bool

	mu      sync.Mutex
	tunnels []string
	relays  []string
}

func newFakeWorker(t *testing.T, forbidden ...string) *fakeWorker {
	t.Helper()
	worker := &fakeWorker{forbidden: map[string]bool{}}
	for _, target := range forbidden {
		worker.forbidden[target] = true
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/tunnel", worker.tunnel)
	mux.HandleFunc("/proxy", worker.relay)
	worker.server = httptest.NewServer(mux)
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
	target := req.Header.Get(roundproxy.TargetHeader)
	worker.mu.Lock()
	worker.tunnels = append(worker.tunnels, target)
	worker.mu.Unlock()

	refuse := func(code string) {
		_ = conn.Write(ctx, websocket.MessageText, []byte(code))
		_ = conn.Close(websocket.StatusPolicyViolation, code)
	}
	if req.Header.Get(roundproxy.TokenHeader) != token {
		refuse("client_not_allowed")
	} else if worker.forbidden[target] {
		refuse(roundproxy.CodeTargetForbidden)
	} else if tcp, err := net.Dial("tcp", target); err != nil {
		refuse("connect_failed")
	} else {
		defer tcp.Close()
		_ = conn.Write(ctx, websocket.MessageText, []byte("ok"))
		stream := websocket.NetConn(ctx, conn, websocket.MessageBinary)
		defer stream.Close()
		go func() {
			_, _ = io.Copy(tcp, stream)
			_ = tcp.Close()
		}()
		_, _ = io.Copy(stream, tcp)
	}
}

func (worker *fakeWorker) relay(resp http.ResponseWriter, req *http.Request) {
	if worker.platformError.Load() {
		resp.WriteHeader(http.StatusServiceUnavailable)
		return
	}

	target := req.Header.Get(roundproxy.TargetHeader)
	worker.mu.Lock()
	worker.relays = append(worker.relays, target)
	worker.mu.Unlock()

	if req.Header.Get(roundproxy.TokenHeader) != token {
		resp.Header().Set(roundproxy.ErrorHeader, "client_not_allowed")
		resp.WriteHeader(http.StatusForbidden)
		return
	}
	out, err := http.NewRequestWithContext(req.Context(), req.Method, target, req.Body)
	if err != nil {
		resp.Header().Set(roundproxy.ErrorHeader, "target_invalid")
		resp.WriteHeader(http.StatusBadRequest)
		return
	}
	out.Header = req.Header.Clone()
	upstream, err := http.DefaultTransport.RoundTrip(out)
	if err != nil {
		resp.Header().Set(roundproxy.ErrorHeader, "upstream_unavailable")
		resp.WriteHeader(http.StatusBadGateway)
		return
	}
	defer upstream.Body.Close()
	for name, values := range upstream.Header {
		resp.Header()[name] = values
	}
	resp.Header().Set(roundproxy.UpstreamHeader, "1")
	resp.WriteHeader(upstream.StatusCode)
	_, _ = io.Copy(resp, upstream.Body)
}

func (worker *fakeWorker) calls() (tunnels, relays []string) {
	worker.mu.Lock()
	defer worker.mu.Unlock()
	return append([]string(nil), worker.tunnels...), append([]string(nil), worker.relays...)
}

func newClient(t *testing.T, worker *fakeWorker, opts roundproxy.Options) *roundproxy.Client {
	t.Helper()
	opts.BaseURL = worker.server.URL
	if opts.Token == "" {
		opts.Token = token
	}
	client, err := roundproxy.New(opts)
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
	client := newClient(t, worker, roundproxy.Options{TLSClientConfig: &tls.Config{RootCAs: roots}})
	response, err := (&http.Client{Transport: client}).Post(target.URL, "text/plain", strings.NewReader("hello"))
	require.NoError(t, err)
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	require.NoError(t, err)

	require.Equal(t, "POST hello", string(body))
	tunnels, relays := worker.calls()
	require.Equal(t, []string{target.Listener.Addr().String()}, tunnels)
	require.Empty(t, relays)
}

func TestTunnelVerifiesTargetCertificate(t *testing.T) {
	t.Parallel()

	target := httptest.NewTLSServer(http.HandlerFunc(echoHandler))
	defer target.Close()

	client := newClient(t, newFakeWorker(t), roundproxy.Options{})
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

	client := newClient(t, newFakeWorker(t), roundproxy.Options{})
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

func TestRefusalsAreRelayErrors(t *testing.T) {
	t.Parallel()

	worker := newFakeWorker(t)
	client := newClient(t, worker, roundproxy.Options{Token: "wrong"})

	_, err := client.DialContext(context.Background(), "tcp", "127.0.0.1:1")
	var relayErr roundproxy.RelayError
	require.ErrorAs(t, err, &relayErr)
	require.Equal(t, "client_not_allowed", relayErr.Code)

	_, err = client.DialContext(context.Background(), "udp", "127.0.0.1:1")
	require.Error(t, err)

	worker.platformError.Store(true)
	_, err = client.DialContext(context.Background(), "tcp", "127.0.0.1:1")
	require.ErrorAs(t, err, &relayErr)
	require.Equal(t, roundproxy.CodeTunnelUnavailable, relayErr.Code)
}

func TestForbiddenTargetGoesByRelay(t *testing.T) {
	t.Parallel()

	target := httptest.NewServer(http.HandlerFunc(echoHandler))
	defer target.Close()
	authority := target.Listener.Addr().String()
	worker := newFakeWorker(t, authority)
	client := &http.Client{Transport: newClient(t, worker, roundproxy.Options{})}

	for _, body := range []string{"first", "second"} {
		req, err := http.NewRequest(http.MethodPost, target.URL, bytes.NewReader([]byte(body)))
		require.NoError(t, err)
		response, err := client.Do(req)
		require.NoError(t, err)
		reply, err := io.ReadAll(response.Body)
		require.NoError(t, err)
		require.NoError(t, response.Body.Close())
		require.Equal(t, "POST "+body, string(reply))
	}

	// the tunnel is tried once: the route is remembered
	tunnels, relays := worker.calls()
	require.Equal(t, []string{authority}, tunnels)
	require.Equal(t, []string{target.URL, target.URL}, relays)
}

func TestForbiddenTargetWithoutRepeatableBodyFails(t *testing.T) {
	t.Parallel()

	target := httptest.NewServer(http.HandlerFunc(echoHandler))
	defer target.Close()
	worker := newFakeWorker(t, target.Listener.Addr().String())
	client := &http.Client{Transport: newClient(t, worker, roundproxy.Options{})}

	req, err := http.NewRequest(http.MethodPost, target.URL, io.NopCloser(strings.NewReader("stream")))
	require.NoError(t, err)
	_, err = client.Do(req)

	require.ErrorContains(t, err, "cannot be repeated")
	_, relays := worker.calls()
	require.Empty(t, relays)
}

func TestRelayFollowsRelativeRedirects(t *testing.T) {
	t.Parallel()

	target := httptest.NewServer(http.HandlerFunc(func(resp http.ResponseWriter, req *http.Request) {
		if req.URL.Path == "/start" {
			http.Redirect(resp, req, "/next", http.StatusFound)
		} else {
			_, _ = io.WriteString(resp, req.URL.Path)
		}
	}))
	defer target.Close()
	worker := newFakeWorker(t, target.Listener.Addr().String())
	client := &http.Client{Transport: newClient(t, worker, roundproxy.Options{})}

	response, err := client.Get(target.URL + "/start")
	require.NoError(t, err)
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	require.NoError(t, err)

	require.Equal(t, "/next", string(body))
	_, relays := worker.calls()
	require.Equal(t, []string{target.URL + "/start", target.URL + "/next"}, relays)
}

func TestRelayFailures(t *testing.T) {
	t.Parallel()

	target := httptest.NewServer(http.HandlerFunc(echoHandler))
	defer target.Close()
	authority := target.Listener.Addr().String()

	t.Run("roundproxy code", func(t *testing.T) {
		worker := newFakeWorker(t, authority)
		client := newClient(t, worker, roundproxy.Options{})
		// learn the route with the right token, then lose access
		response, err := (&http.Client{Transport: client}).Get(target.URL)
		require.NoError(t, err)
		require.NoError(t, response.Body.Close())

		wrong := newClient(t, worker, roundproxy.Options{Token: "wrong"})
		_, err = (&http.Client{Transport: wrong}).Get(target.URL)
		var relayErr roundproxy.RelayError
		require.ErrorAs(t, err, &relayErr)
		require.Equal(t, "client_not_allowed", relayErr.Code)
	})

	t.Run("platform response", func(t *testing.T) {
		worker := newFakeWorker(t, authority)
		client := newClient(t, worker, roundproxy.Options{})
		response, err := (&http.Client{Transport: client}).Get(target.URL)
		require.NoError(t, err)
		require.NoError(t, response.Body.Close())

		worker.platformError.Store(true)
		_, err = (&http.Client{Transport: client}).Get(target.URL)
		var relayErr roundproxy.RelayError
		require.ErrorAs(t, err, &relayErr)
		require.Equal(t, roundproxy.CodeRelayUnrecognized, relayErr.Code)
		require.Equal(t, http.StatusServiceUnavailable, relayErr.StatusCode)
	})
}

func TestRejectedRequestsCloseTheirBody(t *testing.T) {
	t.Parallel()

	client := newClient(t, newFakeWorker(t), roundproxy.Options{})
	for _, url := range []string{"ftp://example.com/file", "https://example.com"} {
		body := &trackedBody{Reader: strings.NewReader("x")}
		req, err := http.NewRequest(http.MethodPost, url, body)
		require.NoError(t, err)
		req.Host = "other.example.com"

		_, err = client.RoundTrip(req)
		require.Error(t, err)
		require.True(t, body.closed, url)
	}
}

func TestNewRejectsInvalidBaseURL(t *testing.T) {
	t.Parallel()

	for _, base := range []string{
		"roundproxy.example.com",
		"ftp://roundproxy.example.com",
		"://",
		"https://roundproxy.example.com/prefix",
	} {
		_, err := roundproxy.New(roundproxy.Options{BaseURL: base})
		require.Error(t, err, base)
	}
}

func TestDialContextHonorsCancellation(t *testing.T) {
	t.Parallel()

	client := newClient(t, newFakeWorker(t), roundproxy.Options{})
	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	_, err := client.DialContext(ctx, "tcp", "127.0.0.1:1")
	require.True(t, errors.Is(err, context.Canceled), err)
}

type trackedBody struct {
	io.Reader
	closed bool
}

func (body *trackedBody) Close() error {
	body.closed = true
	return nil
}
