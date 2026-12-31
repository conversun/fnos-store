package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"
)

var (
	dockerSocket = "/var/run/docker.sock"
	// pullStallTimeout applies while layers are still downloading. Unpacking a
	// large layer can legitimately stay silent for minutes.
	pullStallTimeout = 60 * time.Second
	errPullStalled   = errors.New("镜像源长时间没有传输数据")
)

// dockerEngine talks to the Docker Engine API. Unlike `docker pull` without a
// terminal, it reports bytes, which real progress and stall detection need.
type dockerEngine struct {
	socket string
	client *http.Client
}

func newDockerEngine(socket string) *dockerEngine {
	return &dockerEngine{socket: socket, client: &http.Client{Transport: &http.Transport{
		DisableKeepAlives: true,
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 10 * time.Second}).DialContext(ctx, "unix", socket)
		},
	}}}
}

func (e *dockerEngine) available() bool {
	_, err := os.Stat(e.socket)
	return err == nil
}

type pullEvent struct {
	Status   string `json:"status"`
	ID       string `json:"id"`
	Error    string `json:"error"`
	Progress struct {
		Current int64 `json:"current"`
		Total   int64 `json:"total"`
	} `json:"progressDetail"`
}

func (e *dockerEngine) do(ctx context.Context, method, path string) (*http.Response, error) {
	req, err := http.NewRequestWithContext(ctx, method, "http://docker"+path, nil)
	if err != nil {
		return nil, err
	}
	resp, err := e.client.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode >= 300 {
		defer resp.Body.Close()
		var body struct {
			Message string `json:"message"`
		}
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 64*1024))
		if json.Unmarshal(raw, &body) != nil || body.Message == "" {
			body.Message = resp.Status
		}
		return nil, errors.New(body.Message)
	}
	return resp, nil
}

// pull fetches ref and reports overall progress. It gives up with
// errPullStalled when the source stops sending data.
func (e *dockerEngine) pull(parent context.Context, ref string, report func(percent int, downloaded int64)) error {
	ctx, cancel := context.WithCancelCause(parent)
	defer cancel(nil)
	stall := time.AfterFunc(pullStallTimeout, func() { cancel(errPullStalled) })
	defer stall.Stop()
	fail := func(err error) error {
		if parent.Err() != nil {
			return parent.Err()
		}
		if errors.Is(context.Cause(ctx), errPullStalled) {
			return errPullStalled
		}
		return err
	}

	name, tag := splitImageRef(ref)
	resp, err := e.do(ctx, http.MethodPost, "/images/create?"+url.Values{"fromImage": {name}, "tag": {tag}}.Encode())
	if err != nil {
		return fail(err)
	}
	defer resp.Body.Close()

	progress := pullProgress{layers: map[string]*pullLayer{}}
	decoder := json.NewDecoder(resp.Body)
	for {
		var event pullEvent
		if err := decoder.Decode(&event); err == io.EOF {
			return fail(nil)
		} else if err != nil {
			return fail(err)
		}
		if event.Error != "" {
			return fail(errors.New(event.Error))
		}
		progress.apply(event)
		if progress.downloading() {
			stall.Reset(pullStallTimeout)
		} else {
			stall.Stop()
		}
		report(progress.percent(), progress.downloaded())
	}
}

// tag names a pulled image. Compose looks images up by the name in its file.
func (e *dockerEngine) tag(ctx context.Context, source, target string) error {
	repo, tag := splitImageRef(target)
	return e.discard(ctx, http.MethodPost, "/images/"+source+"/tag?"+url.Values{"repo": {repo}, "tag": {tag}}.Encode())
}

// untag drops a name from an image that keeps at least one other name.
func (e *dockerEngine) untag(ctx context.Context, ref string) error {
	return e.discard(ctx, http.MethodDelete, "/images/"+ref+"?noprune=true")
}

func (e *dockerEngine) discard(ctx context.Context, method, path string) error {
	resp, err := e.do(ctx, method, path)
	if err != nil {
		return err
	}
	return resp.Body.Close()
}

// splitImageRef separates the tag or digest. A colon before the last slash is
// a registry port.
func splitImageRef(ref string) (name, tag string) {
	if name, digest, ok := strings.Cut(ref, "@"); ok {
		return name, digest
	}
	if i := strings.LastIndexByte(ref, ':'); i > strings.LastIndexByte(ref, '/') {
		return ref[:i], ref[i+1:]
	}
	return ref, "latest"
}

// Downloading counts for most of a layer; unpacking is the rest.
const pullDownloadShare = 0.7

type pullLayer struct {
	done  float64
	bytes int64
}

type pullProgress struct {
	layers map[string]*pullLayer
	best   int
}

func (p *pullProgress) apply(event pullEvent) {
	if event.ID == "" || strings.HasPrefix(event.Status, "Pulling from") {
		return
	}
	layer := p.layers[event.ID]
	if layer == nil {
		layer = &pullLayer{}
		p.layers[event.ID] = layer
	}
	fraction := 0.0
	if event.Progress.Total > 0 {
		fraction = min(float64(event.Progress.Current)/float64(event.Progress.Total), 1)
	}
	switch event.Status {
	case "Downloading":
		layer.done = pullDownloadShare * fraction
		layer.bytes = event.Progress.Current
	case "Verifying Checksum", "Download complete":
		layer.done = max(layer.done, pullDownloadShare)
	case "Extracting":
		layer.done = pullDownloadShare + (1-pullDownloadShare)*fraction
	case "Pull complete", "Already exists":
		layer.done = 1
	}
}

// downloading reports whether data from the registry is still outstanding.
func (p *pullProgress) downloading() bool {
	for _, layer := range p.layers {
		if layer.done < pullDownloadShare {
			return true
		}
	}
	return len(p.layers) == 0
}

func (p *pullProgress) downloaded() int64 {
	var sum int64
	for _, layer := range p.layers {
		sum += layer.bytes
	}
	return sum
}

// percent never goes back and leaves 100 to the caller.
func (p *pullProgress) percent() int {
	var sum float64
	for _, layer := range p.layers {
		sum += layer.done
	}
	if len(p.layers) > 0 {
		p.best = max(p.best, min(int(sum*100/float64(len(p.layers))), 99))
	}
	return p.best
}

func formatPullError(ref string, err error) string {
	return fmt.Sprintf("%s: %v", ref, err)
}
