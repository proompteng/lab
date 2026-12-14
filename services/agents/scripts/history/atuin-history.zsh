# Source after atuin init zsh. The standard Atuin widgets own the UI and key handling.
_lab_history_refresh() {
  emulate -L zsh
  [[ -x "$HOME/.local/bin/lab-history" && -f "$HOME/.local/share/lab-history/client/authenticated" ]] || return 0
  "$HOME/.local/bin/lab-history" refresh </dev/null >/dev/null 2>&1 &!
}
autoload -Uz add-zsh-hook
add-zsh-hook precmd _lab_history_refresh

_lab_atuin_search() {
  emulate -L zsh
  local native=atuin-search original=$BUFFER cursor=$CURSOR
  [[ $KEYMAP == viins ]] && native=atuin-search-viins
  zle -I
  if ! "$HOME/.local/bin/lab-history" native </dev/null; then
    print -u2 'Shared history unavailable. Opening personal Atuin history.'
    zle "$native"
    return
  fi
  local -x ATUIN_DATA_DIR="$HOME/.local/share/lab-history/native"
  local -x ATUIN_DB_PATH="$ATUIN_DATA_DIR/history.db"
  local -x ATUIN_AUTO_SYNC=false ATUIN_DAEMON__ENABLED=false ATUIN_ENTER_ACCEPT=false
  zle "$native"
  if [[ "$BUFFER" == '# [summary] '* ]]; then
    BUFFER=$original
    CURSOR=$cursor
    zle reset-prompt
  fi
}

lab_bind_history() {
  bindkey -M emacs '^R' atuin-search-shared
  bindkey -M viins '^R' atuin-search-shared
  bindkey -M emacs '^X^R' atuin-search
  bindkey -M viins '^X^R' atuin-search-viins
}
zle -N atuin-search-shared _lab_atuin_search
lab_bind_history
