import { bootstrapApplication } from '@angular/platform-browser';
import { Workspace } from './app/workspace/workspace';
import { workspaceIcons } from './app/workspace/icons';

bootstrapApplication(Workspace, { providers: [workspaceIcons()] });
