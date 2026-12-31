package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"fnos-store/internal/config"
	"fnos-store/internal/core"
)

// isPullAbortError reports whether trying another source is pointless: the
// user cancelled or the disk is full. Everything else, including timeouts the
// Docker daemon reports, is specific to one source.
func isPullAbortError(ctx context.Context, err error) bool {
	return ctx.Err() != nil || isDiskFull(err)
}

func isDiskFull(err error) bool {
	return err != nil && strings.Contains(err.Error(), "no space left on device")
}

// canonicalImageRef spells out what Docker implies: "nginx:1" is
// "docker.io/library/nginx:1".
func canonicalImageRef(image string) string {
	registry, path, ok := strings.Cut(image, "/")
	if !ok || (!strings.ContainsAny(registry, ".:") && registry != "localhost") {
		registry, path = "docker.io", image
	}
	if registry == "docker.io" && !strings.Contains(path, "/") {
		path = "library/" + path
	}
	return registry + "/" + path
}

// pullImage makes image available under the exact name compose will use. The
// selected mirror goes first; if it fails, the other sources are asked which
// of them really carry this image before any of them is tried.
func pullImage(ctx context.Context, engine *dockerEngine, stream *sseStream, image string, cfg config.Config, message string) error {
	canonical := canonicalImageRef(image)
	selected, others := config.DockerPullRefs(canonical, cfg)
	if strings.Contains(image, "@") {
		// A digest cannot be tagged, so a copy pulled under a mirror's name
		// would not be found by compose.
		selected, others = canonical, nil
	}

	var candidates []string
	if selected != "" {
		candidates = []string{selected}
	}
	var attempts []string
	for i := 0; ; i++ {
		if i == len(candidates) {
			if others == nil {
				break
			}
			if i > 0 {
				_ = stream.sendProgress(progressPayload{Step: "pulling", Message: "镜像源拉取失败，正在检测备用镜像源..."})
			}
			candidates = append(candidates, core.RankByProbe(ctx, others, canonical, probeImage)...)
			others = nil
		}
		ref := candidates[i]
		if i > 0 {
			_ = stream.sendProgress(progressPayload{
				Step:    "pulling",
				Message: fmt.Sprintf("镜像源拉取失败，正在尝试备用镜像源 (%d/%d)...", i+1, len(candidates)),
			})
		}
		err := engine.pull(ctx, ref, pullReporter(stream, message, config.DockerSourceLabel(ref, canonical, cfg)))
		if err == nil {
			return nameImage(ctx, engine, ref, canonical)
		}
		if isDiskFull(err) {
			return fmt.Errorf("Docker 镜像拉取失败: Docker 所在存储空间不足，请清理后重试\n%v", err)
		}
		if isPullAbortError(ctx, err) {
			return fmt.Errorf("Docker 镜像拉取失败: %w", err)
		}
		attempts = append(attempts, formatPullError(ref, err))
	}
	return fmt.Errorf("Docker 镜像拉取失败: 已尝试 %d 个镜像源均失败:\n%s\n请尝试在 Docker 设置中更换镜像加速源后重试",
		len(attempts), strings.Join(attempts, "\n"))
}

// nameImage moves a mirror's name to the canonical one. Leaving both would
// keep the image on disk after the app is uninstalled.
func nameImage(ctx context.Context, engine *dockerEngine, pulled, canonical string) error {
	if pulled == canonical {
		return nil
	}
	if err := engine.tag(ctx, pulled, canonical); err != nil {
		return fmt.Errorf("Docker 镜像已下载，但无法标记为 %s: %w", canonical, err)
	}
	if err := engine.untag(ctx, pulled); err != nil {
		log.Printf("docker untag %s: %v", pulled, err)
	}
	return nil
}

func pullReporter(stream *sseStream, message, mirror string) func(int, int64) {
	start := time.Now()
	var lastSend time.Time
	return func(percent int, downloaded int64) {
		now := time.Now()
		if now.Sub(lastSend) < 200*time.Millisecond {
			return
		}
		lastSend = now
		var speed int64
		if elapsed := now.Sub(start).Seconds(); elapsed > 0 {
			speed = int64(float64(downloaded) / elapsed)
		}
		_ = stream.sendProgress(progressPayload{
			Step: "pulling", Progress: percent, Message: message, Speed: speed, Downloaded: downloaded, Mirror: mirror,
		})
	}
}

const manifestTypes = "application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, " +
	"application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json"

var authParam = regexp.MustCompile(`(\w+)="([^"]*)"`)

// probeImage asks a registry for the image's manifest, with the anonymous
// token exchange a pull would do. Merely answering /v2/ proves nothing:
// allowlisted mirrors do that and then refuse the image.
func probeImage(ctx context.Context, ref string) error {
	name, tag := splitImageRef(ref)
	host, repo, ok := strings.Cut(name, "/")
	if !ok {
		return fmt.Errorf("invalid image ref %q", ref)
	}
	if host == "docker.io" {
		host = "registry-1.docker.io"
	}
	manifest := "https://" + host + "/v2/" + repo + "/manifests/" + tag

	resp, err := headManifest(ctx, manifest, "")
	if err != nil {
		return err
	}
	if resp.StatusCode == http.StatusUnauthorized {
		token, err := anonymousToken(ctx, resp.Header.Get("WWW-Authenticate"), repo)
		if err != nil {
			return err
		}
		if resp, err = headManifest(ctx, manifest, token); err != nil {
			return err
		}
	}
	if resp.StatusCode != http.StatusOK {
		return errors.New(resp.Status)
	}
	if resp.Header.Get("Docker-Content-Digest") == "" && !strings.HasPrefix(resp.Header.Get("Content-Type"), "application/vnd.") {
		return errors.New("not a registry response")
	}
	return nil
}

func headManifest(ctx context.Context, manifest, token string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodHead, manifest, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", manifestTypes)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return nil, err
	}
	return resp, resp.Body.Close()
}

func anonymousToken(ctx context.Context, challenge, repo string) (string, error) {
	params := map[string]string{}
	for _, m := range authParam.FindAllStringSubmatch(challenge, -1) {
		params[m[1]] = m[2]
	}
	if !strings.HasPrefix(challenge, "Bearer ") || !strings.HasPrefix(params["realm"], "https://") {
		return "", errors.New("registry requires a login")
	}
	scope := params["scope"]
	if scope == "" {
		scope = "repository:" + repo + ":pull"
	}
	query := url.Values{"service": {params["service"]}, "scope": {scope}}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, params["realm"]+"?"+query.Encode(), nil)
	if err != nil {
		return "", err
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	var body struct {
		Token       string `json:"token"`
		AccessToken string `json:"access_token"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		return "", err
	}
	if body.Token == "" {
		body.Token = body.AccessToken
	}
	return body.Token, nil
}
