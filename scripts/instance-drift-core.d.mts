// instance-drift-core.mjs 的类型声明（src/ 侧复用它的判定，不复制第二份实现——Task 0009）。
export declare const DEFAULT_PORT = 43120;
export declare function instanceDrift(input: { processStart: number; backendArtifact?: number; frontendArtifact?: number }): { state: "clean" | "backend-stale" | "frontend-ahead" | "both-ahead" | "unknown"; detail: string; next: string };
export declare function pidOnPort(port: number): number | undefined;
export declare function processStartOf(pid: number): number | undefined;
export declare function collectDrift(repoRoot: string, port?: number): Promise<{ port: number; pid?: number; processStart?: number; backendArtifact?: number; frontendArtifact?: number; verdict: { state: string; detail: string; next: string } }>;
