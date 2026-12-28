package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
)

var errCodexHistoryItemTooLarge = errors.New("Codex history item exceeded the protocol byte limit")

// Match only the response envelope emitted by the pinned app-server. A
// notification, nested id or server request must never resolve a local read.
var historyReply = regexp.MustCompile(`^\s*\{\s*"id"\s*:\s*([1-9][0-9]{0,19})\s*,\s*"result"\s*:\s*\{\s*"data"\s*:\s*\[`)

type largeHistoryPage struct{ complete int }

func (*largeHistoryPage) Error() string { return "Codex history page exceeded the protocol byte limit" }

func (supervisor *codexSupervisor) rejectLargeHistoryPage(generation *codexProcessGeneration, prefix []byte) bool {
	match := historyReply.FindSubmatchIndex(prefix)
	if match == nil {
		return false
	}
	key := string(prefix[match[2]:match[3]])
	supervisor.mu.Lock()
	pending := supervisor.pending[key]
	if generation != supervisor.generation || pending.method != "thread/items/list" {
		supervisor.mu.Unlock()
		return false
	}
	delete(supervisor.pending, key)
	supervisor.mu.Unlock()

	// Count complete items in the bounded prefix only to size the next
	// request. Never return truncated data or construct a cursor ourselves.
	decoder := json.NewDecoder(bytes.NewReader(prefix[match[1]-1:]))
	_, _ = decoder.Token() // '[' from the matched envelope
	page := &largeHistoryPage{}
	for decoder.More() {
		if err := decoder.Decode(&struct{}{}); err != nil {
			break
		}
		page.complete++
	}
	pending.reply <- codexPendingResult{localErr: page}
	return true
}

func (supervisor *codexSupervisor) requestHistoryPage(ctx context.Context, params json.RawMessage, waitReady bool, generation *codexProcessGeneration) (codexCallResult, error) {
	if generation == nil {
		supervisor.mu.Lock()
		generation = supervisor.generation
		supervisor.mu.Unlock()
	}
	for {
		result, err := supervisor.requestWithLateReply(ctx, "thread/items/list", params, waitReady, generation, nil)
		var large *largeHistoryPage
		if !errors.As(err, &large) {
			return result, err
		}
		var request map[string]json.RawMessage
		var limit int
		if json.Unmarshal(params, &request) != nil || json.Unmarshal(request["limit"], &limit) != nil || limit <= 1 {
			return codexCallResult{}, errCodexHistoryItemTooLarge
		}
		// Keep the same thread, direction, cursor, deadline and app-server
		// generation. Halving also bounds retries if the conversation changes.
		request["limit"] = json.RawMessage(strconv.Itoa(min(limit/2, max(1, large.complete))))
		params, err = json.Marshal(request)
		if err != nil {
			return codexCallResult{}, err
		}
	}
}
