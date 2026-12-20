//go:build integration

// Against the real Worker under `wrangler dev`: run by test/integration/run.mjs,
// once with tunnels through connect() and once through the egress container
// (PROXY_TEST_EGRESS=container).
package proxy_test

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/themakers/proxy"
)

func integrationOptions(t *testing.T) proxy.Options {
	t.Helper()
	address := os.Getenv("PROXY_TEST_URL")
	require.NotEmpty(t, address, "PROXY_TEST_URL: run through test/integration/run.mjs")
	return proxy.Options{URL: address, Token: os.Getenv("PROXY_TEST_TOKEN")}
}

func containerEgress() bool {
	return os.Getenv("PROXY_TEST_EGRESS") == "container"
}

func TestIntegrationTunnelCarriesHTTPS(t *testing.T) {
	if containerEgress() {
		// a local container reaches no host of this machine: wrangler dev
		// diverts its traffic (see TestIntegrationContainerCarriesTunnel)
		t.Skip("connect() egress only")
	} else {
		// connect() reaches this machine's 127.0.0.1
	}

	target := httptest.NewTLSServer(http.HandlerFunc(echoHandler))
	defer target.Close()
	roots := x509.NewCertPool()
	roots.AddCert(target.Certificate())

	opts := integrationOptions(t)
	opts.TLSClientConfig = &tls.Config{RootCAs: roots}
	client, err := proxy.New(opts)
	require.NoError(t, err)
	defer client.CloseIdleConnections()

	response, err := (&http.Client{Transport: client}).Post(target.URL, "text/plain", strings.NewReader("hello"))
	require.NoError(t, err)
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	require.NoError(t, err)

	require.Equal(t, "POST hello", string(body))
}

// Worker → Durable Object → container → TCP: the tunnel's target is the
// container's own health endpoint, the one address it reaches under wrangler dev.
func TestIntegrationContainerCarriesTunnel(t *testing.T) {
	if !containerEgress() {
		t.Skip("container egress only")
	} else {
		// the Worker runs with CONTAINER_EGRESS=all
	}

	client, err := proxy.New(integrationOptions(t))
	require.NoError(t, err)
	conn, err := client.DialContext(context.Background(), "tcp", "127.0.0.1:8080")
	require.NoError(t, err)
	defer conn.Close()

	_, err = conn.Write([]byte("GET /health HTTP/1.1\r\nHost: egress\r\nConnection: close\r\n\r\n"))
	require.NoError(t, err)
	response, err := io.ReadAll(conn)
	require.NoError(t, err)
	require.True(t, strings.HasPrefix(string(response), "HTTP/1.1 200 OK"), string(response))
}

func TestIntegrationRefusesUnknownClient(t *testing.T) {
	opts := integrationOptions(t)
	opts.Token = "unknown"
	client, err := proxy.New(opts)
	require.NoError(t, err)

	_, err = client.DialContext(context.Background(), "tcp", "127.0.0.1:1")

	var proxyErr proxy.Error
	require.ErrorAs(t, err, &proxyErr)
	require.Equal(t, "client_not_allowed", proxyErr.Code)
}
