package core

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
)

type DownloadRequest struct {
	URLs     []string
	FileName string
	AppName  string
	// DirectURL is the upstream entry in URLs. Working mirrors go before it.
	DirectURL string
	// SHA256 is the expected digest, when the catalog knows it. A verified
	// file already on disk is reused.
	SHA256 string
	Size   int64
	// OnSource, when set, is told which URL is tried next.
	OnSource func(url string)
}

// A transfer below stallMinBytes per stallWindow is dead for practical
// purposes; move on to the next source instead of hanging on it.
const stallMinBytes = 64 * 1024

var (
	stallWindow = 30 * time.Second
	errStalled  = errors.New("下载停滞")
)

type Downloader struct {
	httpClient  *http.Client
	downloadDir string
	tmpDir      string

	mu       sync.Mutex
	finished map[string]finishedDownload
}

// finishedDownload remembers a package the catalog has no digest for, so the
// install that follows a wizard lookup need not fetch the same file again.
type finishedDownload struct {
	url, sha256 string
	at          time.Time
}

// reuseWindow bounds how long such a package stands in for its URL.
const reuseWindow = 30 * time.Minute

func NewDownloader(downloadDir string) *Downloader {
	if downloadDir == "" {
		downloadDir = os.TempDir()
	}
	transport := &http.Transport{
		DialContext: (&net.Dialer{
			Timeout: 30 * time.Second,
		}).DialContext,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
	}
	return &Downloader{
		httpClient:  &http.Client{Transport: transport},
		downloadDir: downloadDir,
		finished:    make(map[string]finishedDownload),
		tmpDir:      os.TempDir(),
	}
}

// staleFpkAge bounds how long a finished package may wait for its install.
const staleFpkAge = 24 * time.Hour

// staleTmpAge is how old a temp file must be before cleanup may reap it. A
// younger file may belong to an in-flight download — deleting it out from
// under os.Rename was conversun/fnos-apps#245.
const staleTmpAge = time.Hour

// CleanupStaleTmpFiles reaps ABANDONED downloads: temp files older than
// staleTmpAge and finished packages older than staleFpkAge. It is safe to run while a download is in flight.
func (d *Downloader) CleanupStaleTmpFiles() error {
	entries, err := os.ReadDir(d.downloadDir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}

	for _, entry := range entries {
		if entry.IsDir() {
			continue
		}
		maxAge := staleTmpAge
		switch {
		case strings.HasSuffix(entry.Name(), ".fpk.tmp"):
		case strings.HasSuffix(entry.Name(), ".fpk"):
			maxAge = staleFpkAge
		default:
			continue
		}
		info, err := entry.Info()
		if err != nil {
			continue
		}
		if time.Since(info.ModTime()) < maxAge {
			continue
		}
		_ = os.Remove(filepath.Join(d.downloadDir, entry.Name()))
	}
	return nil
}

func (d *Downloader) Download(ctx context.Context, req DownloadRequest, progress func(downloaded, total int64)) (string, error) {
	if req.FileName == "" {
		return "", errors.New("file name is required")
	}

	if err := os.MkdirAll(d.downloadDir, 0o755); err != nil {
		return "", fmt.Errorf("create download dir: %w", err)
	}

	_ = d.CleanupStaleTmpFiles()

	prefixedName := req.AppName + "-" + req.FileName
	finalPath := filepath.Join(d.downloadDir, prefixedName)
	if want := d.expectedDigest(finalPath, req); want != "" && verifySHA256(ctx, finalPath, want) == nil {
		return finalPath, nil
	}

	if err := checkSpace(d.tmpDir, 0); err != nil {
		return "", err
	}
	if err := checkSpace(d.downloadDir, req.Size); err != nil {
		return "", err
	}

	urls := req.URLs

	if len(urls) == 0 {
		return "", errors.New("download urls are empty")
	}

	var lastErr error
	for i := 0; i < len(urls); i++ {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		// The chosen source goes first unprobed. Only when it fails is it
		// worth asking the others which of them can serve this very file.
		if i == 1 && len(urls) > 2 {
			urls = append(urls[:1:1], RankByProbe(ctx, urls[1:], req.DirectURL, d.probeFpk)...)
		}
		url := urls[i]
		if req.OnSource != nil {
			req.OnSource(url)
		}

		// A unique temp file per attempt: the deterministic finalPath+".tmp"
		// let any second actor (OS /tmp reaper, stale cleanup, retry) delete
		// the in-flight file under os.Rename (conversun/fnos-apps#245). The
		// ".fpk.tmp" suffix is kept so CleanupStaleTmpFiles still matches.
		tmp, err := os.CreateTemp(d.downloadDir, prefixedName+".*.fpk.tmp")
		if err != nil {
			return "", fmt.Errorf("create temp file: %w", err)
		}
		tmpPath := tmp.Name()
		if err := tmp.Close(); err != nil {
			_ = os.Remove(tmpPath)
			return "", fmt.Errorf("close temp file: %w", err)
		}

		err = d.downloadFromURL(ctx, url, tmpPath, progress)
		if err == nil && req.SHA256 != "" {
			err = verifySHA256(ctx, tmpPath, req.SHA256)
		}
		if err != nil {
			lastErr = err
			_ = os.Remove(tmpPath)
			continue
		}

		var digest string
		if req.SHA256 == "" && req.DirectURL != "" {
			// Best effort: without a digest the next request downloads again.
			digest, _ = fileSHA256(ctx, tmpPath)
		}
		if err := ctx.Err(); err != nil {
			_ = os.Remove(tmpPath)
			return "", err
		}

		if err := os.Rename(tmpPath, finalPath); err != nil {
			_ = os.Remove(tmpPath)
			return "", fmt.Errorf("rename %q to %q: %w", tmpPath, finalPath, err)
		}
		if digest != "" {
			d.mu.Lock()
			d.finished[finalPath] = finishedDownload{url: req.DirectURL, sha256: digest, at: time.Now()}
			d.mu.Unlock()
		}
		return finalPath, nil
	}

	return "", lastErr
}

// expectedDigest returns the digest that lets the file at path be reused.
func (d *Downloader) expectedDigest(path string, req DownloadRequest) string {
	if req.SHA256 != "" {
		return req.SHA256
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	done, ok := d.finished[path]
	if !ok || req.DirectURL == "" || done.url != req.DirectURL || time.Since(done.at) > reuseWindow {
		return ""
	}
	return done.sha256
}

// probeFpk checks that url serves the start of a package, not an error page.
func (d *Downloader) probeFpk(ctx context.Context, url string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Range", "bytes=0-65535")
	resp, err := d.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusPartialContent {
		return fmt.Errorf("probe %q: %s", url, resp.Status)
	}
	head, err := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
	if err != nil {
		return err
	}
	if len(head) < 2 || head[0] != 0x1f || head[1] != 0x8b {
		return fmt.Errorf("probe %q: not a gzip file", url)
	}
	return nil
}

// watchStall cancels the transfer when too little arrives within a window.
func watchStall(ctx context.Context, window time.Duration, received *atomic.Int64, cancel context.CancelCauseFunc) {
	ticker := time.NewTicker(window)
	defer ticker.Stop()
	var before int64
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			now := received.Load()
			if now-before < stallMinBytes {
				cancel(errStalled)
				return
			}
			before = now
		}
	}
}

func fileSHA256(ctx context.Context, path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, validationReader{ctx, f}); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func verifySHA256(ctx context.Context, path, want string) error {
	got, err := fileSHA256(ctx, path)
	if err != nil {
		return err
	}
	if !strings.EqualFold(got, want) {
		return fmt.Errorf("安装包校验失败：内容与发布者的文件不一致（SHA-256 %s）", got)
	}
	return nil
}

func (d *Downloader) downloadFromURL(parent context.Context, url, dstPath string, progress func(downloaded, total int64)) error {
	ctx, cancel := context.WithCancelCause(parent)
	defer cancel(nil)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return err
	}

	resp, err := d.httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		if resp.StatusCode == http.StatusNotFound {
			return fmt.Errorf("download %q: %s。请在商店检查更新，并确认该版本提供当前架构的安装包", url, resp.Status)
		}
		return fmt.Errorf("download %q: %s", url, resp.Status)
	}

	f, err := os.OpenFile(dstPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o644)
	if err != nil {
		return err
	}
	defer f.Close()

	var received atomic.Int64
	go watchStall(ctx, stallWindow, &received, cancel)

	total := resp.ContentLength
	buf := make([]byte, 128*1024)
	var downloaded int64
	for {
		n, readErr := resp.Body.Read(buf)
		if n > 0 {
			if _, err := f.Write(buf[:n]); err != nil {
				return err
			}
			downloaded += int64(n)
			received.Store(downloaded)
			if progress != nil {
				progress(downloaded, total)
			}
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				break
			}
			if errors.Is(context.Cause(ctx), errStalled) {
				return fmt.Errorf("download %q: %w", url, errStalled)
			}
			return readErr
		}
	}
	// The watchdog only covers the transfer, not the checks below.
	cancel(nil)

	if err := f.Sync(); err != nil {
		return err
	}

	return validateFpk(parent, dstPath)
}

type validationReader struct {
	ctx context.Context
	src io.Reader
}

func (r validationReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.src.Read(p)
}

// validateFpk checks the complete gzip stream and its tar archive for a
// root manifest and corruption, including corruption after the manifest.
//
// Size alone cannot be the gate in either direction. Docker-mode fpks ship
// no binaries and legitimately land under 10 KiB (astrbot 4.27.4 is 8483
// bytes, conversun/fnos-apps#284), while a mirror answering 200 with a
// full-size HTML error page defeats any size floor. Archive structure is
// the actual contract the installer relies on.
func validateFpk(ctx context.Context, path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	gz, err := gzip.NewReader(f)
	if err != nil {
		return fmt.Errorf("downloaded file is not a valid fpk archive: %w", err)
	}
	defer gz.Close()

	reader := validationReader{ctx, gz}
	tr := tar.NewReader(reader)
	hasManifest := false
	for {
		hdr, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return fmt.Errorf("downloaded fpk is truncated or corrupt: %w", err)
		}
		if hdr.Typeflag == tar.TypeReg && (hdr.Name == "manifest" || hdr.Name == "./manifest") {
			hasManifest = true
		}
	}

	// The tar EOF marker can come before the end of the gzip stream.
	// Reading through gzip EOF checks its trailer, including the checksum.
	if _, err := io.Copy(io.Discard, reader); err != nil {
		return fmt.Errorf("downloaded fpk is truncated or corrupt: %w", err)
	}
	if !hasManifest {
		return errors.New("downloaded fpk has no regular root manifest")
	}
	return nil
}

func checkSpace(dir string, extra int64) error {
	var stat syscall.Statfs_t
	if err := syscall.Statfs(dir, &stat); err != nil {
		return fmt.Errorf("statfs %q: %w", dir, err)
	}

	available := stat.Bavail * uint64(stat.Bsize)
	required := uint64(64*1024*1024) + uint64(max(extra, 0))
	if available < required {
		return fmt.Errorf("insufficient free space in %s: %d bytes available, %d required", dir, available, required)
	}
	return nil
}
