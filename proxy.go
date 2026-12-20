// Package proxy is the Go client of a proxy deployment: a Cloudflare Worker
// that carries TCP connections through a WebSocket tunnel. The protocol is
// described in PROTOCOL.md.
package proxy

import (
	"crypto/tls"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"time"
)

const (
	TargetHeader = "X-Proxy-Target"
	TokenHeader  = "X-Proxy-Token"
)

// Failure codes the client adds to those of PROTOCOL.md.
const (
	// No WebSocket to the Worker: unreachable, or the platform's own error.
	CodeTunnelUnavailable = "tunnel_unavailable"
	// The Worker broke the protocol.
	CodeProtocolError = "protocol_error"
)

// Error is a failure of the proxy itself, as opposed to one of the target:
// a code of PROTOCOL.md, CodeTunnelUnavailable or CodeProtocolError.
type Error struct {
	Code string
}

func (err Error) Error() string {
	return fmt.Sprintf("proxy failed: %s", err.Code)
}

type Options struct {
	// The deployment's address, e.g. https://proxy.example.workers.dev
	URL string
	// Not needed when the deployment admits this machine by IP.
	Token string
	// Carries the WebSocket handshakes to the Worker; http.DefaultTransport if nil.
	Base http.RoundTripper
	// TLS to the targets (custom roots, client certificates); the defaults if nil.
	TLSClientConfig *tls.Config
}

// Client is an http.RoundTripper whose connections go through the tunnel, TLS
// end to end; DialContext gives plain TCP connections.
type Client struct {
	endpoint  url.URL
	token     string
	base      http.RoundTripper
	transport *http.Transport
}

func New(opts Options) (*Client, error) {
	endpoint, err := url.Parse(opts.URL)
	if err != nil {
		return nil, fmt.Errorf("proxy URL: %w", err)
	} else if endpoint.Scheme != "http" && endpoint.Scheme != "https" {
		return nil, errors.New("proxy URL must use http or https")
	} else if endpoint.Host == "" {
		return nil, errors.New("proxy URL must be absolute")
	}

	client := &Client{
		endpoint: *endpoint,
		token:    opts.Token,
		base:     opts.Base,
	}
	if client.base == nil {
		client.base = http.DefaultTransport
	} else {
		// the caller's transport
	}

	client.transport = &http.Transport{
		DialContext:       client.DialContext,
		TLSClientConfig:   opts.TLSClientConfig,
		ForceAttemptHTTP2: true,
		MaxIdleConns:      100,
		// Cloudflare closes a WebSocket idle for 100 s.
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ExpectContinueTimeout: 1 * time.Second,
	}

	return client, nil
}

// CloseIdleConnections closes the idle tunnels of the connection pool.
func (client *Client) CloseIdleConnections() {
	client.transport.CloseIdleConnections()
}

func (client *Client) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL == nil {
		closeBody(req)
		return nil, errors.New("proxy request URL is required")
	} else if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
		closeBody(req)
		return nil, errors.New("proxy target must use http or https")
	} else {
		return client.transport.RoundTrip(req)
	}
}

func closeBody(req *http.Request) {
	if req.Body != nil {
		_ = req.Body.Close()
	} else {
		// nothing to close
	}
}
