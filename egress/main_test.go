package main

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/require"
)

func dialTunnel(t *testing.T, server *httptest.Server, target string) (*websocket.Conn, string) {
	t.Helper()
	conn, _, err := websocket.Dial(context.Background(), server.URL+"/any/path", &websocket.DialOptions{
		HTTPHeader: http.Header{"X-Proxy-Target": []string{target}},
	})
	require.NoError(t, err)
	kind, status, err := conn.Read(context.Background())
	require.NoError(t, err)
	require.Equal(t, websocket.MessageText, kind)
	return conn, string(status)
}

func TestTunnelCarriesBytesBothWays(t *testing.T) {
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
	server := httptest.NewServer(newHandler(&net.Dialer{}))
	defer server.Close()

	conn, status := dialTunnel(t, server, listener.Addr().String())
	require.Equal(t, "ok", status)
	stream := websocket.NetConn(context.Background(), conn, websocket.MessageBinary)
	defer stream.Close()

	_, err = stream.Write([]byte("ping"))
	require.NoError(t, err)
	reply := make([]byte, 4)
	_, err = io.ReadFull(stream, reply)
	require.NoError(t, err)
	require.Equal(t, "ping", string(reply))
}

func TestTunnelEndsWhenTargetCloses(t *testing.T) {
	t.Parallel()

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer listener.Close()
	go func() {
		if conn, err := listener.Accept(); err == nil {
			_, _ = conn.Write([]byte("bye"))
			_ = conn.Close()
		}
	}()
	server := httptest.NewServer(newHandler(&net.Dialer{}))
	defer server.Close()

	conn, status := dialTunnel(t, server, listener.Addr().String())
	require.Equal(t, "ok", status)
	stream := websocket.NetConn(context.Background(), conn, websocket.MessageBinary)
	defer stream.Close()

	body, err := io.ReadAll(stream)
	require.NoError(t, err)
	require.Equal(t, "bye", string(body))
}

func TestTunnelRefusals(t *testing.T) {
	t.Parallel()

	closed, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	refusedTarget := closed.Addr().String()
	require.NoError(t, closed.Close())
	server := httptest.NewServer(newHandler(&net.Dialer{Timeout: 5 * time.Second}))
	defer server.Close()

	for target, code := range map[string]string{
		"example.com":  "target_invalid",
		"":             "target_invalid",
		refusedTarget: "connect_failed",
	} {
		conn, status := dialTunnel(t, server, target)
		require.Equal(t, code, status, target)
		_, _, err := conn.Read(context.Background())
		require.Equal(t, websocket.StatusPolicyViolation, websocket.CloseStatus(err), target)
	}
}

func TestHealth(t *testing.T) {
	t.Parallel()

	server := httptest.NewServer(newHandler(&net.Dialer{}))
	defer server.Close()

	response, err := http.Get(server.URL + "/health")
	require.NoError(t, err)
	_, _ = io.Copy(io.Discard, response.Body)
	require.NoError(t, response.Body.Close())
	require.Equal(t, http.StatusOK, response.StatusCode)
}
