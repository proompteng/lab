# Load after atuin init. Reapply the bindings from zvm_after_init when using zsh-vi-mode.
_lab_history_candidates() {
  emulate -L zsh
  local -a filters
  if [[ "$WIDGET" == lab-human-history ]]; then
    filters=(--author '$all-user')
  else
    local shared="$HOME/.local/share/lab-history/shared.fzf"
    [[ ! -r "$shared" ]] || command cat -- "$shared"
  fi
  command atuin search --filter-mode global --limit 10000 --timezone UTC --print0 \
    --format '{time}\t{author}\t{exit}\t{command}' "${filters[@]}" -- ''
}

_lab_history_refresh() {
  emulate -L zsh
  [[ -x "$HOME/.local/bin/lab-history" && -f "$HOME/.local/share/lab-history/client/authenticated" ]] || return 0
  "$HOME/.local/bin/lab-history" refresh </dev/null >/dev/null 2>&1 &!
}
autoload -Uz add-zsh-hook
add-zsh-hook precmd _lab_history_refresh

_lab_history_select() {
  emulate -L zsh
  local picked
  _lab_history_refresh
  zle -I
  local activity="$HOME/.local/share/lab-history/activity.fzf"
  picked=$({
    _lab_history_candidates | LC_ALL=C command sort -zrs -k1,2
    [[ "$WIDGET" == lab-human-history || ! -r "$activity" ]] || command cat -- "$activity"
  } | FZF_DEFAULT_OPTS='' FZF_DEFAULT_OPTS_FILE=/dev/null \
    command fzf --read0 --delimiter=$'\t' --with-nth=2.. --scheme=history --no-multi --height=70% --layout=reverse \
    --prompt='history > ' --header='Enter edits full commands · Summaries are read-only · Esc cancels' --query="$LBUFFER")
  if [[ "$picked" == *$'\t'*$'\t'*$'\t'* ]]; then
    BUFFER=${picked#*$'\t'*$'\t'*$'\t'}
    CURSOR=$#BUFFER
  fi
  zle reset-prompt
}

lab_bind_history() {
  local keymap
  for keymap in emacs viins; do
    bindkey -M "$keymap" '^R' lab-combined-history
    bindkey -M "$keymap" '^X^R' lab-human-history
  done
}
zle -N lab-combined-history _lab_history_select
zle -N lab-human-history _lab_history_select
lab_bind_history
