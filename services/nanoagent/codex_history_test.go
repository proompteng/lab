package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"
)

func requestTestPage(t *testing.T, supervisor *codexSupervisor, limit int) <-chan codexPendingResult {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	t.Cleanup(cancel)
	done := make(chan codexPendingResult, 1)
	go func() {
		params := fmt.Sprintf(`{"threadId":"cat","cursor":"keep","sortDirection":"desc","limit":%d}`, limit)
		page, err := supervisor.call(ctx, "thread/items/list", json.RawMessage(params))
		done <- codexPendingResult{result: page.result, eventSequence: page.eventSequence, localErr: err}
	}()
	return done
}

func TestOversizedHistoryReadsASmallerPageWithoutPublishingAWarnEvent(t *testing.T) {
	t.Parallel()
	supervisor, writer := readyCodexSupervisor(t)
	done := requestTestPage(t, supervisor, 100)
	request := readCodexWireRequest(t, writer)
	image := `{"turnId":"one","item":{"type":"imageGeneration","result":"` + strings.Repeat("a", 160) + `"}}`
	huge := fmt.Sprintf(`{"id":%s,"result":{"data":[%s],"nextCursor":null}}`, request.ID, strings.Repeat(image+",", 500)+image)
	normal := `{"method":"item/agentMessage/delta","params":{"delta":"still running"}}`
	supervisor.readMessagesWithLimit(nil, supervisor.generation, strings.NewReader(huge+"\n"+normal+"\n"), 512)
	retry := readCodexWireRequest(t, writer)
	if retry.Method != "thread/items/list" || string(retry.ID) == string(request.ID) || string(retry.Params) != `{"cursor":"keep","limit":2,"sortDirection":"desc","threadId":"cat"}` {
		t.Fatalf("unexpected page retry: %s %s %s", retry.Method, retry.ID, retry.Params)
	}
	page := `{"data":[` + image + `,` + image + `],"nextCursor":"older"}`
	supervisor.readMessagesWithLimit(nil, supervisor.generation, strings.NewReader(fmt.Sprintf(`{"id":%s,"result":%s}`, retry.ID, page)), 512)
	result := <-done
	if result.localErr != nil || string(result.result) != page || result.eventSequence != 1 {
		t.Fatalf("did not preserve actual page, cursor and sequence: %+v", result)
	}
	if len(supervisor.pending) != 0 || supervisor.workUnknown || len(supervisor.buffer) != 1 || supervisor.buffer[0].Method != "item/agentMessage/delta" {
		t.Fatal("oversized read poisoned event state or left a pending call")
	}
}

func TestOneOversizedHistoryItemFailsPromptly(t *testing.T) {
	t.Parallel()
	supervisor, writer := readyCodexSupervisor(t)
	done := requestTestPage(t, supervisor, 1)
	request := readCodexWireRequest(t, writer)
	huge := fmt.Sprintf(`{"id":%s,"result":{"data":[{"item":{"result":"%s"}}]}}`, request.ID, strings.Repeat("x", 1024))
	supervisor.readMessagesWithLimit(nil, supervisor.generation, strings.NewReader(huge+"\n"), 256)
	if result := <-done; !errors.Is(result.localErr, errCodexHistoryItemTooLarge) || len(supervisor.pending) != 0 || supervisor.sequence != 0 || supervisor.workUnknown {
		t.Fatalf("single item did not fail cleanly: %v", result.localErr)
	}
}

func TestLargeHistoryRepliesMatchOnlyAnActiveHistoryRead(t *testing.T) {
	t.Parallel()
	supervisor, writer := readyCodexSupervisor(t)
	done := requestTestPage(t, supervisor, 100)
	req := readCodexWireRequest(t, writer)
	supervisor.mu.Lock()
	supervisor.pending["777"] = codexPendingRequest{method: "turn/start", reply: make(chan codexPendingResult, 1)}
	supervisor.mu.Unlock()
	id := string(req.ID)
	for _, prefix := range []string{
		`{"method":"notification","params":{"id":` + id + `,"result":{"data":[`,
		`{"id":` + id + `,"method":"request","result":{"data":[`,
		`{"id":777,"result":{"data":[`,
		`{"id":99,"result":{"data":[`,
		`{"id":` + id + `,"result":{"other":[`,
	} {
		if supervisor.rejectLargeHistoryPage(supervisor.generation, []byte(prefix)) {
			t.Fatal("accepted an unrelated message")
		}
	}
	if supervisor.rejectLargeHistoryPage(newCodexProcessGeneration(), []byte(`{"id":`+id+`,"result":{"data":[`)) {
		t.Fatal("accepted stale generation")
	}
	supervisor.resolveResponse(codexRPCMessage{ID: req.ID, Result: json.RawMessage(`{"data":[],"nextCursor":null}`)})
	if result := <-done; result.localErr != nil {
		t.Fatal(result.localErr)
	}
}
