FROM mcr.microsoft.com/devcontainers/typescript-node:5-26-bookworm

# Rust for the core (crates/core, crates/core-wasm; `npm run dev` / `build` compile it to WebAssembly).
# rustup only: the pinned toolchain and the wasm32 target come from rust-toolchain.toml on first use.
# The wasm-bindgen CLI must be EXACTLY the version pinned in crates/core-wasm/Cargo.toml (keep in step;
# apps/web/scripts/build-core.mjs says so when they differ).
ARG RUST_TOOLCHAIN=1.100.1
ARG WASM_BINDGEN_VERSION=0.2.130
USER node
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
      | sh -s -- -y --profile minimal --default-toolchain none \
  && . "$HOME/.cargo/env" \
  && rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal \
  && cargo +"$RUST_TOOLCHAIN" install wasm-bindgen-cli --version "$WASM_BINDGEN_VERSION" --locked \
  && rm -rf "$HOME/.cargo/registry" "$HOME/.cargo/git"
USER root
ENV PATH=/home/node/.cargo/bin:$PATH
