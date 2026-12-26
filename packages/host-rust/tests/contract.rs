use std::process::Command;

#[test]
fn shared_stdio_contract() {
    let status = Command::new("node")
        .current_dir("../host")
        .args([
            "../../node_modules/vitest/vitest.mjs",
            "run",
            "src/__tests__/stdio-contract.test.ts",
        ])
        .env("ZIMO_TEST_RUST_HOST", env!("CARGO_BIN_EXE_zimo-host"))
        .status()
        .unwrap();
    assert!(status.success());
}
