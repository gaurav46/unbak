#!/usr/bin/env bash
# Idempotent, non-interactive environment setup for unbak development.
# Installs tools required by CONTRIBUTING.md and .github/workflows/ci.yml.
set -euo pipefail

CARGO_DENY_VERSION="0.22.3"
LYCHEE_VERSION="0.24.2"

CARGO_BIN_DIR="${CARGO_HOME:-$HOME/.cargo}/bin"
LOCAL_BIN_DIR="$HOME/.local/bin"
mkdir -p "$CARGO_BIN_DIR" "$LOCAL_BIN_DIR"

# Ensure non-interactive bash shells source PATH exports from ~/.bashrc.
if [ "$(uname -s)" = "Linux" ] && [ -f "$HOME/.bashrc" ]; then
    sed -i '/case \$- in/,/esac/d' "$HOME/.bashrc" 2>/dev/null || true
    PATH_LINE='export PATH="$HOME/.local/bin:${CARGO_HOME:-$HOME/.cargo}/bin:$PATH"'
    grep -qxF "$PATH_LINE" "$HOME/.bashrc" || printf '%s\n' "$PATH_LINE" >> "$HOME/.bashrc"
fi
export PATH="$LOCAL_BIN_DIR:$CARGO_BIN_DIR:$PATH"

# Ensure the Rust toolchain and components declared in rust-toolchain.toml are installed.
if command -v rustup >/dev/null 2>&1; then
    rustup show active-toolchain >/dev/null
fi

TMP_DIRS=()
cleanup() {
    for d in ${TMP_DIRS[@]+"${TMP_DIRS[@]}"}; do
        rm -rf "$d"
    done
}
trap cleanup EXIT

download_and_verify() {
    local url="$1"
    local expected_sha256="$2"
    local dest="$3"

    curl -fsSL "$url" -o "$dest"
    printf '%s  %s\n' "$expected_sha256" "$dest" | sha256sum -c - >/dev/null
}

install_cargo_deny() {
    if command -v cargo-deny >/dev/null 2>&1; then
        return 0
    fi

    local os arch target sha256 tmp
    os="$(uname -s)"
    arch="$(uname -m)"
    target=""
    sha256=""

    if [ "$os" = "Linux" ]; then
        case "$arch" in
            x86_64)
                target="x86_64-unknown-linux-musl"
                sha256="f035cdae94653ba549241b4ef9e442b35649e9f7f5c1ee462381571763a9ff8c"
                ;;
            aarch64)
                target="aarch64-unknown-linux-musl"
                sha256="7058ed596d0c395c793f8b9da2a5f9c1701bcf80988bead0e3774b30fc15b68d"
                ;;
        esac
    fi

    if [ -n "$target" ]; then
        tmp="$(mktemp -d)"
        TMP_DIRS+=("$tmp")
        download_and_verify \
            "https://github.com/EmbarkStudios/cargo-deny/releases/download/${CARGO_DENY_VERSION}/cargo-deny-${CARGO_DENY_VERSION}-${target}.tar.gz" \
            "$sha256" \
            "$tmp/cargo-deny.tar.gz"
        tar -xzf "$tmp/cargo-deny.tar.gz" -C "$tmp" --strip-components=1
        install -m 0755 "$tmp/cargo-deny" "$CARGO_BIN_DIR/cargo-deny"
    else
        cargo install --locked --version "$CARGO_DENY_VERSION" cargo-deny
    fi
}

install_lychee() {
    if command -v lychee >/dev/null 2>&1; then
        return 0
    fi

    local os arch target sha256 tmp
    os="$(uname -s)"
    arch="$(uname -m)"
    target=""
    sha256=""

    if [ "$os" = "Linux" ]; then
        case "$arch" in
            x86_64)
                target="x86_64-unknown-linux-musl"
                sha256="73657a111819a30c47c08352896796f23d64e4eb2b3ed39b6d32149241566fc5"
                ;;
            aarch64)
                target="aarch64-unknown-linux-musl"
                sha256="5d0b0e3aeab240f41920c633a6eaf97599be6eedda034b36e858ede7dba5e535"
                ;;
        esac
    fi

    if [ -n "$target" ]; then
        tmp="$(mktemp -d)"
        TMP_DIRS+=("$tmp")
        download_and_verify \
            "https://github.com/lycheeverse/lychee/releases/download/lychee-v${LYCHEE_VERSION}/lychee-${target}.tar.gz" \
            "$sha256" \
            "$tmp/lychee.tar.gz"
        tar -xzf "$tmp/lychee.tar.gz" -C "$tmp" --strip-components=1
        install -m 0755 "$tmp/lychee" "$LOCAL_BIN_DIR/lychee"
    else
        cargo install --locked --version "$LYCHEE_VERSION" lychee
    fi
}

install_cargo_deny
install_lychee

# Fetch workspace dependencies once Cargo.toml / ui/package.json land.
if [ -f Cargo.toml ]; then
    if [ -f Cargo.lock ]; then
        cargo fetch --locked
    else
        cargo fetch
    fi
fi

if [ -f ui/package.json ]; then
    if [ -f ui/package-lock.json ]; then
        (cd ui && npm ci)
    else
        echo "error: ui/package-lock.json is required for reproducible npm ci installs" >&2
        exit 1
    fi
fi

# Enable versioned repository git hooks when running inside a Git work tree.
if command -v git >/dev/null 2>&1 && git rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    git config core.hooksPath .githooks
fi
