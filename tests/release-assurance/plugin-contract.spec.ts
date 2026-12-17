/** Compatibility contract for third-party analyzer plugins. */

import { readFileSync } from "fs";
import * as path from "path";
import {
  ALLOWED_PLUGIN_TRANSITIONS,
  AnalyzerPluginLifecycle,
  AnalyzerPluginLifecycleError,
} from "../../libs/engine/core/analyzer-plugin-contract";

const released = JSON.parse(
  readFileSync(path.join(__dirname, "fixtures", "plugin-contract-v1.json"), "utf8"),
) as { transitions: Record<string, string[]> };

const context = { gasguardVersion: "1.0.0", workdir: "/workspace" };

describe("analyzer plugin contract v1", () => {
  it("keeps the released state machine", () => {
    expect(ALLOWED_PLUGIN_TRANSITIONS).toEqual(released.transitions);
  });

  it("accepts a plugin with only a name and a version", async () => {
    const lifecycle = new AnalyzerPluginLifecycle(context);
    lifecycle.register({ name: "minimal", version: "1.0.0" });

    await lifecycle.initialize("minimal");
    lifecycle.markReady("minimal");
    await lifecycle.dispose("minimal");

    expect(lifecycle.stateOf("minimal")).toBe("disposed");
  });

  it("calls each hook once, with the released context", async () => {
    const initialize = jest.fn();
    const dispose = jest.fn();
    const lifecycle = new AnalyzerPluginLifecycle(context);
    lifecycle.register({ name: "hooked", version: "1.0.0", initialize, dispose });

    await lifecycle.initialize("hooked");
    await lifecycle.dispose("hooked");
    await expect(lifecycle.dispose("hooked")).rejects.toThrow(AnalyzerPluginLifecycleError);

    expect(initialize).toHaveBeenCalledTimes(1);
    expect(initialize).toHaveBeenCalledWith(context);
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it("blocks plugins that break the contract", () => {
    const lifecycle = new AnalyzerPluginLifecycle(context);
    expect(() => lifecycle.register({ name: " ", version: "1.0.0" })).toThrow(
      AnalyzerPluginLifecycleError,
    );

    lifecycle.register({ name: "eager", version: "1.0.0" });
    expect(() => lifecycle.markReady("eager")).toThrow("cannot move from registered to ready");
    expect(() => lifecycle.register({ name: "eager", version: "2.0.0" })).toThrow("already registered");
  });
});
