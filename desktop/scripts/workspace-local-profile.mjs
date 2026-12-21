// Only the developer packaging entry imports this instead of the release profile.
// Neither a launch argument nor a runtime environment variable can select it.
import { join } from 'node:path';

export function selectProfile(app, _bundle, userHome) {
  app.setName('GateRook Workspace Local');
  return join(userHome, '.gaterook-workspace-local');
}
