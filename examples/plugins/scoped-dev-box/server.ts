import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { devBox } from "./bridge.ts";
import { homedir } from "node:os";
import { join } from "node:path";
export default function plugin(bb: BbPluginApi) {
  const settings = {
    sshAlias: "",
    hostname: "",
    hostId: "",
    projectId: "",
    ownerId: "",
  };
  if (!Object.values(settings).every(Boolean)) return;
  devBox(bb, { ...settings, dataDir: join(homedir(), ".bb") });
}
