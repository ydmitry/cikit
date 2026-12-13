#!/bin/sh
# Install cikit: put the command on your PATH and, when asked, copy the agent skills.
#
# POSIX sh, so it runs the same under dash, bash and the sh of a Mac.
#
# What it touches, and only that:
#   DIR/bin/cikit                  a link to bin/cikit of this checkout
#   <skills folder>/<skill>/       a copy of each skill of this checkout, with a marker file inside that
#                                  lists the files it copied. A skill folder without the marker is never
#                                  replaced or removed, and neither is a file in a copy that is not on the list.

set -eu

MARKER=.installed-by-cikit

usage() {
  cat <<'EOF'
usage: install.sh [--prefix DIR] [--skills DIR] [--uninstall]

  --prefix DIR   link bin/cikit as DIR/bin/cikit (default: $HOME/.local)
  --skills DIR   also copy the five skills of this repository into DIR, one folder
                 each (Claude Code reads ~/.claude/skills). Each copy holds a marker
                 file, .installed-by-cikit, that lists the files cikit copied
  --uninstall    remove what an install put there: the link, and with --skills the
                 files listed in the markers; nothing else
  -h, --help     print this text

It changes only DIR/bin/cikit and the skill folders it made itself. A skill folder of
the same name that has no marker is left alone and that skill is skipped.

Running it again updates the copies it made: a file of a skill that you edited inside
such a copy is replaced by the version of this repository, without a word. Files you
added to the copy stay. Keep your own changes in a skill folder of another name.
EOF
}

say() { printf '%s\n' "$*"; }
warn() { printf 'install.sh: %s\n' "$*" >&2; }

# A mistake in the arguments: say so, show the usage, exit 2.
usage_error() {
  warn "$*"
  usage >&2
  exit 2
}

# A refusal, said before anything is changed.
refuse() {
  warn "$*"
  exit 1
}

# The value of an option that takes a folder: "$1" is the option, "$2" its value. A value that
# looks like another option is a forgotten folder, not a folder named like an option.
need_folder() {
  if [ "$#" -lt 2 ] || [ -z "$2" ]; then
    usage_error "$1 needs a folder"
  fi
  case $2 in
    -*) usage_error "$1 needs a folder, and $2 looks like an option (write ./$2 for a folder of that name)" ;;
  esac
}

PREFIX=
SKILLS_DIR=
UNINSTALL=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --prefix)
      need_folder "$@"
      PREFIX=$2
      shift
      ;;
    --prefix=*)
      PREFIX=${1#--prefix=}
      need_folder --prefix "$PREFIX"
      ;;
    --skills)
      need_folder "$@"
      SKILLS_DIR=$2
      shift
      ;;
    --skills=*)
      SKILLS_DIR=${1#--skills=}
      need_folder --skills "$SKILLS_DIR"
      ;;
    --uninstall)
      UNINSTALL=1
      ;;
    -h | --help)
      usage
      exit 0
      ;;
    -*)
      usage_error "unknown flag: $1"
      ;;
    *)
      usage_error "unknown argument: $1"
      ;;
  esac
  shift
done

if [ -z "$PREFIX" ]; then
  if [ -z "${HOME:-}" ]; then
    usage_error "HOME is not set, so there is no default prefix: give --prefix DIR"
  fi
  PREFIX=$HOME/.local
fi

KIT=$(cd "$(dirname "$0")" && pwd -P)
SOURCE=$KIT/bin/cikit
LINK=$PREFIX/bin/cikit

# The skills of this repository: every folder under skills/ that holds a SKILL.md.
SKILL_NAMES=
for dir in "$KIT"/skills/*/; do
  if [ -f "${dir}SKILL.md" ]; then
    SKILL_NAMES="$SKILL_NAMES $(basename "$dir")"
  fi
done

exists() {
  [ -e "$1" ] || [ -L "$1" ]
}

# The real path of a folder, or nothing when it is not there.
real_dir() {
  (cd "$1" 2>/dev/null && pwd -P) || true
}

# The real path of the nearest folder that exists on the way to "$1", which need not exist yet.
real_dir_or_parent() {
  probe=$1
  while [ ! -d "$probe" ]; do
    next=$(dirname "$probe")
    if [ "$next" = "$probe" ]; then
      break
    fi
    probe=$next
  done
  real_dir "$probe"
}

# True for a path inside a folder that is listed in a marker: relative, with no .. in it.
safe_relative() {
  case $1 in
    '' | /* | .. | ../* | */.. | */../*) return 1 ;;
  esac
  return 0
}

# True for a folder cikit made: a real folder (not a link) that holds the marker.
is_ours() {
  [ -d "$1" ] && [ ! -L "$1" ] && [ -f "$1/$MARKER" ] && [ ! -L "$1/$MARKER" ]
}

# The files of a skill of this checkout, one relative path a line.
skill_files() {
  (cd "$1" && find . \( -type f -o -type l \) | sed 's|^\./||' | sort)
}

# Remove the empty folders on the way up from "$2" (a relative path) to the folder "$1", never the folder itself.
prune_empty() {
  up=$(dirname "$2")
  while [ "$up" != "." ] && [ "$up" != "/" ]; do
    rmdir -- "$1/$up" 2>/dev/null || break
    up=$(dirname "$up")
  done
}

# Refuse every skills folder that is, or lies inside, the skills folder of this checkout, and every skill folder that is
# the checkout's own copy of the skill (or a link to it). Said before anything is changed, by install and by --uninstall.
check_skills_folder() {
  own=$(real_dir "$KIT/skills")
  folder=$(real_dir_or_parent "$SKILLS_DIR")
  if [ -n "$own" ]; then
    case "$folder/" in
      "$own/"*) refuse "--skills $SKILLS_DIR is the skills folder of this checkout (or inside it); give another folder, such as ~/.claude/skills" ;;
    esac
  fi
  for name in $SKILL_NAMES; do
    dest=$SKILLS_DIR/$name
    if [ -d "$dest" ] && [ "$(real_dir "$dest")" = "$(real_dir "$KIT/skills/$name")" ]; then
      refuse "$dest is the checkout's own copy of the skill $name (or a link to it); move it away first"
    fi
  done
}

# ------------------------------------------------------------------------------ uninstall

# Remove the files the marker of "$1" lists and the marker, then the folder when nothing else is in it.
uninstall_skill() {
  dest=$1
  while IFS= read -r file; do
    if safe_relative "$file" && { [ -f "$dest/$file" ] || [ -L "$dest/$file" ]; }; then
      rm -f -- "$dest/$file"
      prune_empty "$dest" "$file"
    fi
  done < "$dest/$MARKER"
  rm -f -- "$dest/$MARKER"
  if rmdir -- "$dest" 2>/dev/null; then
    say "removed $dest"
  else
    say "removed the files cikit copied into $dest; left alone: $dest holds other files"
  fi
}

if [ "$UNINSTALL" -eq 1 ]; then
  if [ -n "$SKILLS_DIR" ]; then
    check_skills_folder
  fi

  if [ -L "$LINK" ] && [ "$(readlink "$LINK")" = "$SOURCE" ]; then
    rm -f -- "$LINK"
    say "removed $LINK"
  elif exists "$LINK"; then
    say "left alone $LINK (it is not a link to $SOURCE)"
  else
    say "nothing to remove at $LINK"
  fi

  if [ -n "$SKILLS_DIR" ]; then
    for name in $SKILL_NAMES; do
      dest=$SKILLS_DIR/$name
      if is_ours "$dest"; then
        uninstall_skill "$dest"
      elif exists "$dest"; then
        say "left alone $dest (cikit did not make it)"
      fi
    done
  fi
  exit 0
fi

# -------------------------------------------------------------------------------- install

# Look at everything first, so that a refusal leaves nothing half done.
if [ ! -x "$SOURCE" ]; then
  refuse "$SOURCE is missing or not executable; run this script from a complete checkout"
fi
if [ -z "$SKILL_NAMES" ] && [ -n "$SKILLS_DIR" ]; then
  refuse "$KIT/skills holds no skill to copy"
fi

LINKED=0
if [ -L "$LINK" ]; then
  target=$(readlink "$LINK")
  if [ "$target" != "$SOURCE" ]; then
    refuse "$LINK is a link to $target, not to this checkout; remove it first if you want this checkout (or choose another --prefix)"
  fi
  LINKED=1
elif exists "$LINK"; then
  refuse "$LINK exists and is not a link; move it away first"
fi

TO_COPY=
SKIPPED=
if [ -n "$SKILLS_DIR" ]; then
  check_skills_folder
  for name in $SKILL_NAMES; do
    dest=$SKILLS_DIR/$name
    if ! exists "$dest" || is_ours "$dest"; then
      TO_COPY="$TO_COPY $name"
    else
      SKIPPED="$SKIPPED $name"
      warn "left alone $dest: it was not made by cikit, so the skill $name is skipped"
    fi
  done
fi

mkdir -p -- "$PREFIX/bin"
if [ "$LINKED" -eq 1 ]; then
  say "already linked $LINK -> $SOURCE"
else
  ln -s -- "$SOURCE" "$LINK"
  say "linked $LINK -> $SOURCE"
fi

# Phase one: copy every skill to a staging folder next to its place. A copy that fails leaves the old copies as they were.
# Phase two: move the staged files in, one rename each.
stage_of() {
  printf '%s\n' "$SKILLS_DIR/.$1.cikit-new"
}

if [ -n "$TO_COPY" ]; then
  mkdir -p -- "$SKILLS_DIR"
  for name in $TO_COPY; do
    stage=$(stage_of "$name")
    rm -rf -- "$stage"
    if ! cp -R -- "$KIT/skills/$name" "$stage"; then
      for undo in $TO_COPY; do
        rm -rf -- "$(stage_of "$undo")"
      done
      refuse "could not copy the skill $name to $stage; nothing was changed in the skills folder"
    fi
  done

  for name in $TO_COPY; do
    stage=$(stage_of "$name")
    dest=$SKILLS_DIR/$name
    new_files=$(skill_files "$KIT/skills/$name")
    if exists "$dest"; then
      old_files=$(cat "$dest/$MARKER")
      while IFS= read -r file; do
        if [ -n "$file" ]; then
          mkdir -p -- "$dest/$(dirname "$file")"
          mv -f -- "$stage/$file" "$dest/$file"
        fi
      done <<EOF
$new_files
EOF
      while IFS= read -r file; do
        if safe_relative "$file" && ! printf '%s\n' "$new_files" | grep -qxF -- "$file"; then
          if [ -f "$dest/$file" ] || [ -L "$dest/$file" ]; then
            rm -f -- "$dest/$file"
            prune_empty "$dest" "$file"
          fi
        fi
      done <<EOF
$old_files
EOF
      printf '%s\n' "$new_files" > "$dest/$MARKER.new"
      mv -f -- "$dest/$MARKER.new" "$dest/$MARKER"
      rm -rf -- "$stage"
    else
      printf '%s\n' "$new_files" > "$stage/$MARKER"
      mv -- "$stage" "$dest"
    fi
    say "copied skill $name to $dest"
  done
fi

# --------------------------------------------------------------------------------- advice

if command -v node >/dev/null 2>&1; then
  if ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 20 || (major === 20 && minor >= 11) ? 0 : 1)'; then
    warn "cikit needs Node 20.11 or newer; this is $(node --version)"
  fi
else
  warn "node is not on your PATH; cikit needs Node 20.11 or newer"
fi

case ":${PATH:-}:" in
  *":$PREFIX/bin:"*) ;;
  *) say "note: $PREFIX/bin is not on your PATH; add it to run cikit by name" ;;
esac

if [ -n "$SKIPPED" ]; then
  warn "skipped the skills$SKIPPED, because folders of those names already exist and cikit did not make them; the rest is installed"
  exit 1
fi
say "done. Next: run cikit doctor inside a repository that has a pull request."
