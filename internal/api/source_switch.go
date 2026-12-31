package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"slices"
	"sync"
)

// The two kinds of transfer a mirror setting applies to.
const (
	transferGitHub = "github"
	transferDocker = "docker"
)

var errSourceSwitched = errors.New("download source switched")

// sourceSwitch lets the user move transfers that are already running to a
// newly selected mirror. Changing the setting alone never interrupts them: a
// transfer keeps the source it started with until this is asked for.
type sourceSwitch struct {
	mu     sync.Mutex
	active map[*transfer]struct{}
}

type transfer struct {
	kind, appname string
	cancel        context.CancelCauseFunc
}

// run executes fetch and, whenever switchAll interrupts it, executes it again.
// fetch must read the mirror setting itself and must be safe to restart, so
// only transfers belong here, never a step that changes an installed app.
func (s *sourceSwitch) run(ctx context.Context, kind, appname string, fetch func(context.Context) error) error {
	for {
		attempt, cancel := context.WithCancelCause(ctx)
		t := &transfer{kind: kind, appname: appname, cancel: cancel}
		s.mu.Lock()
		if s.active == nil {
			s.active = make(map[*transfer]struct{})
		}
		s.active[t] = struct{}{}
		s.mu.Unlock()

		err := fetch(attempt)

		s.mu.Lock()
		delete(s.active, t)
		s.mu.Unlock()
		switched := errors.Is(context.Cause(attempt), errSourceSwitched)
		cancel(nil)
		if err == nil || !switched || ctx.Err() != nil {
			return err
		}
	}
}

// switchAll restarts every running transfer of kind and names their apps.
func (s *sourceSwitch) switchAll(kind string) []string {
	s.mu.Lock()
	defer s.mu.Unlock()
	apps := []string{}
	for t := range s.active {
		if t.kind == kind {
			t.cancel(errSourceSwitched)
			apps = append(apps, t.appname)
		}
	}
	slices.Sort(apps)
	return slices.Compact(apps)
}

func (s *Server) handleSwitchDownloads(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Kind string `json:"kind"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeAPIError(w, http.StatusBadRequest, "invalid json")
		return
	}
	if req.Kind != transferGitHub && req.Kind != transferDocker {
		writeAPIError(w, http.StatusBadRequest, "kind must be github or docker")
		return
	}
	writeJSON(w, http.StatusOK, map[string][]string{"switched": s.pipeline.transfers.switchAll(req.Kind)})
}
