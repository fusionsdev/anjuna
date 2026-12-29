import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const [configArg, ...wranglerArgs] = process.argv.slice(2);
if (!configArg) throw new Error("Pass the tenant template MCP Wrangler config.");
const configPath = resolve(configArg);
const base = dirname(configPath);
const config = Bun.JSONC.parse(await Bun.file(configPath).text());
const binding = { binding: "PANEL_INSTALL", service: "anjuna-web", entrypoint: "McpFastInstallService" };
const services = [...(config.services ?? []).filter((service) => service.binding !== binding.binding), binding];

// The web Worker binds to TemplateImportService first. Connect the reverse binding only after web is deployed.
const dir = await mkdtemp(join(tmpdir(), "anjuna-template-mcp-"));
const output = join(dir, "wrangler.json");
await writeFile(output, JSON.stringify({
  ...config,
  main: resolve(base, config.main),
  d1_databases: config.d1_databases.map((database) => ({ ...database, migrations_dir: resolve(base, database.migrations_dir) })),
  services,
}));
const command = Bun.spawn([process.execPath, "x", "wrangler", "deploy", "--config", output, ...wranglerArgs], {
  cwd: base, stdout: "inherit", stderr: "inherit",
});
process.exitCode = await command.exited;
