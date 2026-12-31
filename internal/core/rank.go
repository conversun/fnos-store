package core

import (
	"context"
	"time"
)

const (
	probeTimeout = 8 * time.Second
	// probeGrace is how long slower candidates may still join once one works.
	probeGrace = 1500 * time.Millisecond
)

// RankByProbe orders fallback sources by what they can serve right now:
// sources that pass probe, fastest first, then last (the upstream itself),
// then everything that failed or was too slow. Nothing is dropped, because a
// failed probe is a hint and not proof.
func RankByProbe(ctx context.Context, sources []string, last string, probe func(context.Context, string) error) []string {
	mirrors := make([]string, 0, len(sources))
	hasLast := false
	for _, s := range sources {
		if s == last {
			hasLast = true
			continue
		}
		mirrors = append(mirrors, s)
	}

	ranked := make([]string, 0, len(sources))
	if len(mirrors) > 1 || hasLast {
		ctx, cancel := context.WithTimeout(ctx, probeTimeout)
		defer cancel()
		type result struct {
			index int
			err   error
		}
		results := make(chan result, len(mirrors))
		for i, s := range mirrors {
			go func() { results <- result{i, probe(ctx, s)} }()
		}
		var grace <-chan time.Time
	collect:
		for range mirrors {
			select {
			case r := <-results:
				if r.err != nil {
					continue
				}
				ranked = append(ranked, mirrors[r.index])
				if grace == nil {
					grace = time.After(probeGrace)
				}
			case <-grace:
				break collect
			case <-ctx.Done():
				break collect
			}
		}
	}

	working := make(map[string]bool, len(ranked))
	for _, s := range ranked {
		working[s] = true
	}
	if hasLast {
		ranked = append(ranked, last)
	}
	for _, s := range mirrors {
		if !working[s] {
			ranked = append(ranked, s)
		}
	}
	return ranked
}
