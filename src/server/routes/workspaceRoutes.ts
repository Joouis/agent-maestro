import type { HttpBindings } from "@hono/node-server";
import { OpenAPIHono, createRoute } from "@hono/zod-openapi";
import * as fs from "fs/promises";
import * as vscode from "vscode";

import { readConfiguration } from "../../utils/config";
import { logger } from "../../utils/logger";
import { ErrorResponseSchema } from "../schemas/common";
import {
  WorkspaceActionResponseSchema,
  WorkspaceUpdateRequestSchema,
  WorkspaceUpdateResponseSchema,
} from "../schemas/vsc";

export interface WorkspaceRoutesOptions {
  /** Override `agent-maestro.allowOutsideWorkspaceAccess` lookup (primarily for tests). */
  getAllowOutsideWorkspaceAccess?: () => boolean;
}

// OpenAPI route definitions
const updateWorkspaceFoldersRoute = createRoute({
  method: "post",
  path: "/workspace/updateWorkspaceFolders",
  tags: ["Workspace"],
  summary: "Update workspace folders",
  description:
    "Adds new workspace folders to the workspace. Note: This operation may fail if existing workspace folders are open. It's recommended to call /workspace/closeAllWorkspaces first to ensure reliability. Both operations will trigger a workspace window reload.",
  request: {
    body: {
      content: {
        "application/json": {
          schema: WorkspaceUpdateRequestSchema,
        },
      },
    },
  },
  responses: {
    200: {
      content: {
        "application/json": {
          schema: WorkspaceUpdateResponseSchema,
        },
      },
      description: "Workspace folders updated successfully",
    },
    400: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Bad request - invalid parameters",
    },
    403: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description:
        "Forbidden - outside workspace access is disabled in settings",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Internal server error",
    },
  },
});

const closeAllWorkspacesRoute = createRoute({
  method: "post",
  path: "/workspace/closeAllWorkspaces",
  tags: ["Workspace"],
  summary: "Close all workspace folders",
  description:
    "Closes all currently open workspace folders in the workspace. This operation will trigger a workspace window reload.",
  responses: {
    200: {
      content: {
        "application/json": {
          schema: WorkspaceActionResponseSchema,
        },
      },
      description: "Workspace folders closed successfully",
    },
    500: {
      content: {
        "application/json": {
          schema: ErrorResponseSchema,
        },
      },
      description: "Internal server error",
    },
  },
});

const reloadWindowRoute = createRoute({
  method: "post",
  path: "/workspace/reloadWindow",
  tags: ["Workspace"],
  summary: "Reload the VS Code window running Agent Maestro",
  description:
    "Runs Developer: Reload Window after sending the response unless a reload command is already pending. Reloading interrupts connections and may stop active turns managed by Podium.",
  responses: {
    202: {
      content: {
        "application/json": { schema: WorkspaceActionResponseSchema },
      },
      description: "Window reload accepted. Completion is not guaranteed.",
    },
  },
});

export function registerWorkspaceRoutes(
  app: OpenAPIHono,
  options: WorkspaceRoutesOptions = {},
) {
  const getAllowOutsideWorkspaceAccess =
    options.getAllowOutsideWorkspaceAccess ??
    (() => readConfiguration().allowOutsideWorkspaceAccess);

  let reloadInFlight = false;
  app.openapi(reloadWindowRoute, (c) => {
    // Reloading shuts down this extension host and its HTTP server.
    const { outgoing } = c.env as HttpBindings;
    outgoing.once("finish", async () => {
      if (outgoing.statusCode !== 202 || reloadInFlight) {
        return;
      }
      reloadInFlight = true;
      try {
        logger.info("Requesting VS Code window reload via the control API");
        await vscode.commands.executeCommand("workbench.action.reloadWindow");
      } catch (error) {
        logger.error("Failed to reload the VS Code window", error);
      } finally {
        reloadInFlight = false;
      }
    });
    return c.json({ message: "VS Code window reload requested." }, 202);
  });

  // POST /api/v1/workspace/updateWorkspaceFolders - Update workspace folders
  app.openapi(updateWorkspaceFoldersRoute, async (c) => {
    try {
      if (!getAllowOutsideWorkspaceAccess()) {
        return c.json(
          {
            message:
              "Updating workspace folders remotely requires enabling 'agent-maestro.allowOutsideWorkspaceAccess' in VS Code settings.",
            code: "workspace_forbidden",
          },
          403,
        );
      }

      const { folders } = await c.req.json();

      // Check if all folders exist before proceeding
      const invalidFolders: string[] = [];
      for (const folder of folders) {
        try {
          const stats = await fs.stat(folder);
          if (!stats.isDirectory()) {
            invalidFolders.push(`${folder} (not a directory)`);
          }
        } catch (error) {
          invalidFolders.push(`${folder} (does not exist)`);
        }
      }

      if (invalidFolders.length > 0) {
        return c.json(
          {
            message: `Invalid folders: ${invalidFolders.join(", ")}`,
          },
          400,
        );
      }

      // Add the new workspace folders
      if (folders.length > 0) {
        // Convert string paths to workspace folders
        const workspaceFolderObjects = folders.map((folderPath: string) => ({
          uri: vscode.Uri.file(folderPath),
        }));

        const addSuccess = vscode.workspace.updateWorkspaceFolders(
          0,
          0,
          ...workspaceFolderObjects,
        );

        if (!addSuccess) {
          return c.json(
            {
              message: "Failed to add new workspace folders",
            },
            500,
          );
        }

        logger.info(`Added ${folders.length} new workspace folders`);
      }

      // Get updated workspace folders
      const workspaceFolders = (vscode.workspace.workspaceFolders || []).map(
        (folder, index) => ({
          uri: folder.uri.toString(),
          name: folder.name,
          index,
        }),
      );

      const response = {
        message: `Successfully updated workspace folders. ${folders.length} folders added.`,
        workspaceFolders,
      };

      logger.info(`Workspace folders updated: added=${folders.length} folders`);

      return c.json(response, 200);
    } catch (error) {
      logger.error("Error updating workspace folders:", error);
      const message =
        error instanceof Error ? error.message : "Unknown error occurred";
      return c.json({ message }, 500);
    }
  });

  // POST /api/v1/workspace/closeAllWorkspaces - Close all workspace folders
  app.openapi(closeAllWorkspacesRoute, async (c) => {
    try {
      // Get current workspace folders count
      const currentWorkspaceFolders = vscode.workspace.workspaceFolders || [];
      const currentCount = currentWorkspaceFolders.length;

      if (currentCount === 0) {
        const response = {
          message: "No workspace folders to close",
        };
        return c.json(response, 200);
      }

      // Close all existing workspaces
      const closeSuccess = vscode.workspace.updateWorkspaceFolders(
        0,
        currentCount,
      );

      if (!closeSuccess) {
        return c.json(
          {
            message: "Failed to close workspace folders",
          },
          500,
        );
      }

      const response = {
        message: `Successfully closed ${currentCount} workspace folders`,
      };

      logger.info(`Closed ${currentCount} workspace folders`);
      return c.json(response, 200);
    } catch (error) {
      logger.error("Error closing workspace folders:", error);
      const message =
        error instanceof Error ? error.message : "Unknown error occurred";
      return c.json({ message }, 500);
    }
  });
}
