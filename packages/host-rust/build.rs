use std::{env, process::Command};

fn main() {
    for path in [
        "contract.mjs",
        "../protocol/dist",
        "../host/dist/db",
        "../host/dist/memory/sql-sandbox.js",
        "../host/dist/adapters",
        "../host/dist/telemetry/token-optimizer.js",
    ] {
        println!("cargo:rerun-if-changed={path}");
    }
    let status = Command::new("node")
        .arg("contract.mjs")
        .arg(env::var_os("OUT_DIR").unwrap())
        .status()
        .expect("Node is needed at build time to export the Zimo contract");
    assert!(
        status.success(),
        "Run pnpm build before building the native Host"
    );
}
