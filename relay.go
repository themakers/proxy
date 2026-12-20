package roundproxy

import (
	"io"
	"net/http"
)

// relay sends req through /proxy. Redirects come back to the caller
// (X-Roundproxy-Redirect: manual), so http.Client follows them as usual; URL
// userinfo is http.Client's to turn into Authorization, as with http.Transport.
func (client *Client) relay(req *http.Request) (*http.Response, error) {
	out := req.Clone(req.Context())
	target := *req.URL
	target.User = nil
	endpoint := client.relayURL
	out.URL = &endpoint
	out.Host = ""
	out.RequestURI = ""
	if out.Header == nil {
		out.Header = make(http.Header)
	} else {
		// cloned already
	}
	out.Header.Set(TargetHeader, target.String())
	out.Header.Set(RedirectHeader, "manual")
	if client.token != "" {
		out.Header.Set(TokenHeader, client.token)
	} else {
		// admitted by IP
	}

	response, err := client.base.RoundTrip(out)
	if err != nil {
		return nil, err
	} else if response.Header.Get(UpstreamHeader) == "1" {
		response.Request = req
		return response, nil
	} else {
		code := response.Header.Get(ErrorHeader)
		if code == "" {
			code = CodeRelayUnrecognized
		} else {
			// roundproxy's own failure
		}
		_, _ = io.Copy(io.Discard, response.Body)
		_ = response.Body.Close()
		return nil, RelayError{StatusCode: response.StatusCode, Code: code}
	}
}
