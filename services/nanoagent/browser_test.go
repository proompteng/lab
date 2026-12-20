package main

import (
	"testing"
	"time"
)

func TestBrowserLaunchTimeout(t *testing.T) {
	for _, test := range []struct {
		elapsed time.Duration
		want    time.Duration
	}{
		{0, 2 * time.Minute},
		{50 * time.Second, 2 * time.Minute},
		{3 * time.Minute, 90 * time.Second},
		{browserInstallTimeout, 30 * time.Second},
		{270 * time.Second, 0},
	} {
		if got := browserLaunchTimeout(test.elapsed); got != test.want {
			t.Errorf("after %v preparation, got %v to launch, want %v", test.elapsed, got, test.want)
		}
	}
}
