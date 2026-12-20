package roundproxy

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"strings"

	"github.com/coder/websocket"
)

// DialContext opens a TCP connection to address (host:port) through the
// tunnel. A refusal of roundproxy is a RelayError: a code of PROTOCOL.md,
// tunnel_unavailable (no WebSocket to the Worker) or protocol_error.
func (client *Client) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	if !strings.HasPrefix(network, "tcp") {
		return nil, fmt.Errorf("roundproxy tunnels tcp only, not %s", network)
	}

	header := http.Header{}
	header.Set(TargetHeader, address)
	if client.token != "" {
		header.Set(TokenHeader, client.token)
	} else {
		// admitted by IP
	}

	conn, _, err := websocket.Dial(ctx, client.tunnelURL.String(), &websocket.DialOptions{
		HTTPClient: &http.Client{Transport: client.base},
		HTTPHeader: header,
	})
	if errors.Is(err, websocket.ErrBadStatus) {
		return nil, fmt.Errorf("roundproxy tunnel to %s: %w (%w)", address, RelayError{Code: CodeTunnelUnavailable}, err)
	} else if err != nil {
		return nil, fmt.Errorf("roundproxy tunnel to %s: %w", address, err)
	}

	if kind, status, err := conn.Read(ctx); err != nil {
		_ = conn.CloseNow()
		return nil, fmt.Errorf("roundproxy tunnel to %s: %w", address, err)
	} else if kind != websocket.MessageText {
		_ = conn.Close(websocket.StatusProtocolError, "binary message before ok")
		return nil, fmt.Errorf("roundproxy tunnel to %s: %w", address, RelayError{Code: CodeProtocolError})
	} else if code := string(status); code != "ok" {
		_ = conn.CloseNow()
		return nil, fmt.Errorf("roundproxy tunnel to %s: %w", address, RelayError{Code: code})
	} else {
		// The connection outlives the dial: its own lifetime, not ctx's.
		return websocket.NetConn(context.WithoutCancel(ctx), conn, websocket.MessageBinary), nil
	}
}
