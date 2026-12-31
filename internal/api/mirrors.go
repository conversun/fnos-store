package api

import (
	"context"
	"errors"
	"io"
	"net/http"
	"sync"
	"time"

	"fnos-store/internal/config"
)

type mirrorCheckResult struct {
	Key       string `json:"key"`
	Label     string `json:"label"`
	LatencyMs int    `json:"latency_ms"`
	Status    string `json:"status"` // "ok", "timeout", "error"
}

type mirrorCheckResponse struct {
	GitHubMirrors []mirrorCheckResult `json:"github_mirrors"`
	DockerMirrors []mirrorCheckResult `json:"docker_mirrors"`
}

const (
	checkTimeout     = 8 * time.Second
	gitHubCheckURL   = "https://github.com/conversun/fnos-store/releases/download/v1.9.17/store-server-linux-amd64"
	gitHubCheckBytes = 256 * 1024
)

// Tried in order: a mirror is judged by an image from a registry it carries.
var dockerCheckImages = []string{
	"docker.io/library/alpine:latest",
	"ghcr.io/paperless-ngx/paperless-ngx:latest",
}

// handleCheckMirrors measures real work: the first 256 KiB of a release file
// through each GitHub mirror, and an image manifest through each registry
// mirror. A reachable host that refuses the content counts as failed.
func (s *Server) handleCheckMirrors(w http.ResponseWriter, r *http.Request) {
	checkType := r.URL.Query().Get("type") // "github", "docker", or "" (both)
	cfg := config.Config{}
	if s.configMgr != nil {
		cfg = s.configMgr.Get()
	}

	resp := mirrorCheckResponse{GitHubMirrors: []mirrorCheckResult{}, DockerMirrors: []mirrorCheckResult{}}
	var mu sync.Mutex
	var wg sync.WaitGroup
	check := func(out *[]mirrorCheckResult, key, label string, probe func(context.Context) error) {
		wg.Go(func() {
			latency, status := timeProbe(r.Context(), probe)
			mu.Lock()
			defer mu.Unlock()
			*out = append(*out, mirrorCheckResult{Key: key, Label: label, LatencyMs: latency, Status: status})
		})
	}

	if checkType != "docker" {
		for _, m := range config.GitHubMirrorOptions() {
			prefix := config.GitHubMirrorPrefix(m.Key, cfg)
			if prefix == "" {
				continue // direct, or custom without an address
			}
			check(&resp.GitHubMirrors, m.Key, m.Label, func(ctx context.Context) error {
				return probeGitHubMirror(ctx, prefix+gitHubCheckURL)
			})
		}
	}
	if checkType != "github" {
		for _, m := range config.DockerMirrorOptions() {
			if m.Key == "custom" {
				m = config.CustomDockerMirror(cfg)
			}
			for _, image := range dockerCheckImages {
				if ref := m.Ref(image); ref != "" {
					check(&resp.DockerMirrors, m.Key, m.Label, func(ctx context.Context) error {
						return probeImage(ctx, ref)
					})
					break
				}
			}
		}
	}
	wg.Wait()
	writeJSON(w, http.StatusOK, resp)
}

func timeProbe(parent context.Context, probe func(context.Context) error) (latencyMs int, status string) {
	ctx, cancel := context.WithTimeout(parent, checkTimeout)
	defer cancel()
	start := time.Now()
	err := probe(ctx)
	latencyMs = int(time.Since(start).Milliseconds())
	switch {
	case err == nil:
		return latencyMs, "ok"
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return latencyMs, "timeout"
	default:
		return latencyMs, "error"
	}
}

func probeGitHubMirror(ctx context.Context, url string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Range", "bytes=0-262143")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return errors.New(resp.Status)
	}
	head := make([]byte, gitHubCheckBytes)
	if _, err := io.ReadFull(resp.Body, head); err != nil {
		return err
	}
	if string(head[:4]) != "\x7fELF" {
		return errors.New("unexpected content")
	}
	return nil
}
