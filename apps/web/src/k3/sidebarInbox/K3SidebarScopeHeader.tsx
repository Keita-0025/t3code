import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";

import { ProjectFavicon } from "~/components/ProjectFavicon";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { textDirection } from "~/textDirection";

export interface K3SidebarScopeHeaderProps {
  readonly scopedProjectGroups: readonly SidebarProjectSnapshot[];
}

export function K3SidebarScopeHeader({ scopedProjectGroups }: K3SidebarScopeHeaderProps) {
  if (scopedProjectGroups.length === 0) return null;

  const singleProject = scopedProjectGroups.length === 1 ? scopedProjectGroups[0] : undefined;
  const label = singleProject
    ? singleProject.displayName
    : scopedProjectGroups.map((project) => project.displayName).join(", ");

  return (
    <div
      data-testid="k3-sidebar-scope-header"
      className="flex min-w-0 items-center gap-2.5 px-1.5 pt-2 pb-0.5 text-sidebar-foreground group-data-[collapsible=icon]:hidden"
    >
      {singleProject ? (
        <span className="flex shrink-0">
          <ProjectFavicon
            project={singleProject}
            fallbackProjects={groupIconFallbacks(singleProject.memberProjects, singleProject)}
            className="size-6"
          />
        </span>
      ) : (
        <span className="flex shrink-0 items-center">
          {scopedProjectGroups.slice(0, 2).map((project, index) => (
            <span
              key={project.projectKey}
              className={
                index === 0 ? "flex" : "-ms-1.5 flex rounded-[25%] bg-sidebar ring-2 ring-sidebar"
              }
            >
              <ProjectFavicon
                project={project}
                fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                className="size-5"
              />
            </span>
          ))}
        </span>
      )}
      <span
        data-testid="k3-sidebar-scope-header-label"
        dir={textDirection(label)}
        className="min-w-0 truncate text-lg leading-tight font-semibold tracking-tight text-sidebar-foreground"
      >
        {label}
      </span>
    </div>
  );
}
