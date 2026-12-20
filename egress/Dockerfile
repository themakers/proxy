# The egress container (see main.go); built by wrangler on deploy.
FROM golang:1.26 AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY main.go ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /egress .

FROM gcr.io/distroless/static-debian12:nonroot
COPY --from=build /egress /egress
EXPOSE 8080
ENTRYPOINT ["/egress"]
