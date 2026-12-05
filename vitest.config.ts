import { defineConfig } from "vitest/config";

/**
 * O serviço roda em Bun, mas o código só depende de `Bun.env` (coberto pelo
 * shim em test/setup.ts). O Vitest roda em Node para permitir a mesma
 * tecnologia de teste usada no FRONT-PWA.
 */
export default defineConfig({
  test: {
    environment: "node",
    globals: false,
    setupFiles: ["./test/setup.ts"],
    include: ["test/**/*.test.ts"],
    // Os testes de integração sobem um MongoDB em memória por arquivo: limita o paralelismo
    pool: "forks",
    maxWorkers: 2,
    testTimeout: 30_000,
    hookTimeout: 60_000,
    coverage: {
      provider: "v8",
      reporter: ["text", "html", "lcov", "json-summary"],
      reportsDirectory: "coverage",
      include: ["src/**/*.ts"],
      exclude: ["src/server.ts"],
      // Gate documentado: 70% de linhas/statements/funções e 60% de branches.
      // A cobertura global atual (~89%) atende; o gate não deve ser rebaixado.
      thresholds: {
        lines: 70,
        statements: 70,
        functions: 70,
        branches: 60,
      },
    },
  },
});
