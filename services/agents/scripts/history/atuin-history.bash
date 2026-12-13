# Source after atuin init bash in interactive Tengri login and non-login shells.
[[ $- == *i* && -n ${ATUIN_SESSION-} ]] || return 0
_lab_history_refresh() {
  [[ -x "$HOME/.local/bin/lab-history" && -d "$HOME/.tengri/relay" ]] || return 0
  ("$HOME/.local/bin/lab-history" --tengri refresh </dev/null >/dev/null 2>&1 &)
}
_lab_history_candidates() {
  local -a filters=()
  if [[ $1 == human ]]; then filters=(--author "\$all-user"); fi
  command atuin search --filter-mode global --limit 10000 --timezone UTC --print0 \
    --format '{time}\t{author}\t{exit}\t{command}' "${filters[@]}" -- ''
  if [[ $1 == all && -d "$HOME/.tengri/relay" ]]; then
    # Ask through the current grant every time. A disconnected guest keeps its own history.
    timeout 12 "$HOME/.local/bin/lab-history" --tengri picker </dev/null 2>/dev/null
  fi
}
_lab_history_select() {
  local picked
  picked=$(_lab_history_candidates "$1" | FZF_DEFAULT_OPTS='' FZF_DEFAULT_OPTS_FILE=/dev/null \
    command fzf --read0 --delimiter=$'\t' --with-nth=2.. --scheme=history --no-multi --height=70% --layout=reverse \
      --prompt='history > ' --header='Enter edits full commands · Summaries are read-only · Esc cancels' --query="$READLINE_LINE") || return 0
  if [[ $picked == *$'\t'*$'\t'*$'\t'* ]]; then
    READLINE_LINE=${picked#*$'\t'*$'\t'*$'\t'}
    READLINE_POINT=${#READLINE_LINE}
  fi
}
precmd_functions+=(_lab_history_refresh)
for _lab_map in emacs-standard vi-insert; do
  bind -m "$_lab_map" -x '"\C-r":_lab_history_select all'
  bind -m "$_lab_map" -x '"\C-x\C-r":_lab_history_select human'
done
unset _lab_map
