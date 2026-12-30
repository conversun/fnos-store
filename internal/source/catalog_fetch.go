package source

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"time"

	"fnos-store/internal/config"
)

type catalogFetcher struct {
	client         *http.Client
	attemptTimeout time.Duration
	budget         time.Duration
}

func newCatalogFetcher() catalogFetcher {
	// Give each mirror up to eight seconds, while allowing only 25 seconds
	// for the full chain before using the on-disk fallback.
	return catalogFetcher{
		client:         &http.Client{},
		attemptTimeout: 8 * time.Second,
		budget:         25 * time.Second,
	}
}

func catalogConfig(mgr *config.Manager) config.Config {
	if mgr == nil {
		return config.Config{Mirror: config.DefaultMirror}
	}
	return mgr.Get()
}

type FetchProgress struct {
	Mirror string
	URL    string
	Status string
	Error  string
}

type ProgressFunc func(FetchProgress)

func fetchCatalog[T any](
	ctx context.Context,
	fetcher catalogFetcher,
	cfg config.Config,
	url string,
	decode func([]byte, string) (T, error),
	onProgress ProgressFunc,
) (T, []byte, error) {
	ctx, cancel := context.WithTimeout(ctx, fetcher.budget)
	defer cancel()

	var zero T
	var lastErr error
	for _, prefix := range config.GitHubFallbackPrefixes(cfg.Mirror, cfg) {
		if err := ctx.Err(); err != nil {
			return zero, nil, err
		}

		progress := FetchProgress{Mirror: mirrorLabelForPrefix(prefix), URL: prefix, Status: "trying"}
		if onProgress != nil {
			onProgress(progress)
		}

		attemptCtx, cancelAttempt := context.WithTimeout(ctx, fetcher.attemptTimeout)
		raw, err := fetcher.fetch(attemptCtx, prefix+url)
		var result T
		if err == nil {
			result, err = decode(raw, prefix)
		}
		if err == nil {
			err = attemptCtx.Err()
		}
		cancelAttempt()

		if err == nil {
			if onProgress != nil {
				progress.Status = "success"
				onProgress(progress)
			}
			return result, raw, nil
		}

		if onProgress != nil {
			progress.Status = "failed"
			progress.Error = err.Error()
			onProgress(progress)
		}
		lastErr = err
	}
	if err := ctx.Err(); err != nil {
		return zero, nil, err
	}
	return zero, nil, lastErr
}

func (f catalogFetcher) fetch(ctx context.Context, url string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, fmt.Errorf("创建请求失败：%w", err)
	}
	req.Header.Set("Cache-Control", "no-cache")

	resp, err := f.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("HTTP 状态异常：%s", resp.Status)
	}

	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		return nil, fmt.Errorf("读取响应失败：%w", err)
	}
	return raw, nil
}

func mirrorLabelForPrefix(prefix string) string {
	if prefix == "" {
		return "直连 GitHub"
	}
	for _, m := range config.GitHubMirrorOptions() {
		if m.URL == prefix {
			return m.Label
		}
	}
	return prefix
}
