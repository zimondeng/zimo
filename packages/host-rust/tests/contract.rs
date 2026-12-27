use std::process::Command;

#[test]
fn shared_stdio_contract() {
    let status = Command::new("node")
        .current_dir("../..")
        .args([
            "node_modules/vitest/vitest.mjs",
            "run",
            "packages/host-rust/tests/stdio-contract.test.ts",
        ])
        .env("ZIMO_TEST_RUST_HOST", env!("CARGO_BIN_EXE_zimo-host"))
        .status()
        .unwrap();
    assert!(status.success());
}

#[test]
fn native_failure_and_permission_evals() {
    let status = Command::new("node")
        .current_dir("../evals")
        .args([
            "../../node_modules/vitest/vitest.mjs",
            "run",
            "--config",
            "vitest.evals.config.ts",
            "src/evals/negative-paths.eval.ts",
            "src/evals/security-adversarial.eval.ts",
            "src/evals/worker-scenarios.eval.ts",
            "src/evals/autonomous-delivery.eval.ts",
        ])
        .env("ZIMO_RUST_HOST", env!("CARGO_BIN_EXE_zimo-host"))
        .status()
        .unwrap();
    assert!(status.success());
}
