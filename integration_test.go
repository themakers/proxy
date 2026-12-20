//go:build integration

// Against the real Worker under `wrangler dev`: run by test/integration/run.mjs.
package roundproxy_test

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

	"github.com/themakers/roundproxy"
)

func integrationOptions(t *testing.T) roundproxy.Options {
	t.Helper()
	base := os.Getenv("ROUNDPROXY_TEST_URL")
	require.NotEmpty(t, base, "ROUNDPROXY_TEST_URL: run through test/integration/run.mjs")
	return roundproxy.Options{BaseURL: base, Token: os.Getenv("ROUNDPROXY_TEST_TOKEN")}
}

func TestIntegrationTunnelCarriesHTTPS(t *testing.T) {
	target := httptest.NewTLSServer(http.HandlerFunc(echoHandler))
	defer target.Close()
	roots := x509.NewCertPool()
	roots.AddCert(target.Certificate())

	opts := integrationOptions(t)
	opts.TLSClientConfig = &tls.Config{RootCAs: roots}
	client, err := roundproxy.New(opts)
	require.NoError(t, err)
	defer client.CloseIdleConnections()

	response, err := (&http.Client{Transport: client}).Post(target.URL, "text/plain", strings.NewReader("hello"))
	require.NoError(t, err)
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	require.NoError(t, err)

	require.Equal(t, "POST hello", string(body))
}

func TestIntegrationRelayAnswersForTheTarget(t *testing.T) {
	target := httptest.NewServer(http.HandlerFunc(echoHandler))
	defer target.Close()
	opts := integrationOptions(t)

	req, err := http.NewRequest(http.MethodPost, opts.BaseURL+"/proxy", strings.NewReader("relayed"))
	require.NoError(t, err)
	req.Header.Set(roundproxy.TargetHeader, target.URL)
	req.Header.Set(roundproxy.TokenHeader, opts.Token)
	response, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	require.NoError(t, err)

	require.Equal(t, "1", response.Header.Get(roundproxy.UpstreamHeader))
	require.Equal(t, "POST relayed", string(body))
}

func TestIntegrationRefusesUnknownClient(t *testing.T) {
	opts := integrationOptions(t)
	opts.Token = "unknown"
	client, err := roundproxy.New(opts)
	require.NoError(t, err)

	_, err = client.DialContext(context.Background(), "tcp", "127.0.0.1:1")

	var relayErr roundproxy.RelayError
	require.ErrorAs(t, err, &relayErr)
	require.Equal(t, "client_not_allowed", relayErr.Code)
}
