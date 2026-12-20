// Package roundproxy is the Go client of a roundproxy deployment: a Cloudflare
// Worker that carries TCP connections (/tunnel) and HTTP requests (/proxy).
// The protocol is described in PROTOCOL.md.
package roundproxy

import (
	"crypto/tls"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"sync"
	"time"
)

const (
	TargetHeader   = "X-Roundproxy-Target"
	TokenHeader    = "X-Roundproxy-Token"
	RedirectHeader = "X-Roundproxy-Redirect"
	ErrorHeader    = "X-Roundproxy-Error"
	UpstreamHeader = "X-Roundproxy-Upstream"
)

// Failure codes the client tells apart; the full list is in PROTOCOL.md.
const (
	CodeTargetForbidden   = "target_forbidden"
	CodeRelayUnrecognized = "relay_unrecognized"
	CodeTunnelUnavailable = "tunnel_unavailable"
	CodeProtocolError     = "protocol_error"
)

// RelayError is a failure of roundproxy itself, as opposed to a response of the
// target. StatusCode is 0 for failures reported inside a tunnel.
type RelayError struct {
	StatusCode int
	Code       string
}

func (err RelayError) Error() string {
	if err.StatusCode == 0 {
		return fmt.Sprintf("roundproxy failed: %s", err.Code)
	} else {
		return fmt.Sprintf("roundproxy failed: status %d, code %s", err.StatusCode, err.Code)
	}
}

type Options struct {
	// The deployment's base URL, e.g. https://roundproxy.example.workers.dev
	BaseURL string
	// Not needed when the deployment admits this machine by IP.
	Token string
	// Carries the requests to the Worker itself; http.DefaultTransport if nil.
	Base http.RoundTripper
	// TLS to the targets reached through the tunnel (custom roots, client
	// certificates); the defaults if nil.
	TLSClientConfig *tls.Config
}

// Client is an http.RoundTripper: requests go through the tunnel, end to end;
// HTTP(S) targets the tunnel refuses (target_forbidden: those behind
// Cloudflare) go through the relay. DialContext gives plain TCP connections.
type Client struct {
	tunnelURL url.URL
	relayURL  url.URL
	token     string
	base      http.RoundTripper
	tunneled  *http.Transport

	// host:port the tunnel refused; they go by the relay
	relayRoutes sync.Map
}

func New(opts Options) (*Client, error) {
	base, err := url.Parse(opts.BaseURL)
	if err != nil {
		return nil, fmt.Errorf("roundproxy base URL: %w", err)
	} else if base.Scheme != "http" && base.Scheme != "https" {
		return nil, errors.New("roundproxy base URL must use http or https")
	} else if base.Host == "" {
		return nil, errors.New("roundproxy base URL must be absolute")
	} else if base.Path != "" && base.Path != "/" {
		return nil, errors.New("roundproxy base URL must be the Worker's origin, without a path")
	}

	client := &Client{
		tunnelURL: *base.ResolveReference(&url.URL{Path: "/tunnel"}),
		relayURL:  *base.ResolveReference(&url.URL{Path: "/proxy"}),
		token:     opts.Token,
		base:      opts.Base,
	}
	if client.base == nil {
		client.base = http.DefaultTransport
	} else {
		// the caller's transport
	}

	client.tunneled = &http.Transport{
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
	client.tunneled.CloseIdleConnections()
}

func (client *Client) RoundTrip(req *http.Request) (*http.Response, error) {
	if req.URL == nil {
		closeBody(req)
		return nil, errors.New("roundproxy request URL is required")
	} else if req.URL.Scheme != "http" && req.URL.Scheme != "https" {
		closeBody(req)
		return nil, errors.New("roundproxy target must use http or https")
	} else if req.Host != "" && req.Host != req.URL.Host {
		closeBody(req)
		return nil, errors.New("roundproxy does not support overriding the target Host")
	}

	authority := authorityOf(req.URL)
	if _, relayOnly := client.relayRoutes.Load(authority); relayOnly {
		return client.relay(req)
	} else if response, err := client.tunneled.RoundTrip(req); err == nil {
		return response, nil
	} else if relayErr := (RelayError{}); !errors.As(err, &relayErr) || relayErr.Code != CodeTargetForbidden {
		return nil, err
	} else {
		client.relayRoutes.Store(authority, struct{}{})
		if retry, err := rewound(req); err != nil {
			return nil, err
		} else {
			return client.relay(retry)
		}
	}
}

// The request again with a fresh body: the tunnel attempt has consumed it.
func rewound(req *http.Request) (*http.Request, error) {
	if req.Body == nil || req.Body == http.NoBody {
		return req, nil
	} else if req.GetBody == nil {
		return nil, fmt.Errorf("roundproxy: %s is reachable by the relay only and the request body cannot be repeated (no GetBody)", req.URL.Host)
	} else if body, err := req.GetBody(); err != nil {
		return nil, fmt.Errorf("roundproxy: repeat request body: %w", err)
	} else {
		retry := req.Clone(req.Context())
		retry.Body = body
		return retry, nil
	}
}

func authorityOf(target *url.URL) string {
	port := target.Port()
	if port != "" {
		// explicit
	} else if target.Scheme == "https" {
		port = "443"
	} else {
		port = "80"
	}
	return net.JoinHostPort(target.Hostname(), port)
}

func closeBody(req *http.Request) {
	if req.Body != nil {
		_ = req.Body.Close()
	} else {
		// nothing to close
	}
}
