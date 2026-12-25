const std = @import("std");
const adw = @import("adw");
const gobject = @import("gobject");
const gtk = @import("gtk");

const smithers = @import("../smithers.zig");
const models = @import("../models.zig");
const ui = @import("../ui.zig");
const logx = @import("../log.zig");
const Common = @import("../class.zig").Common;
const Application = @import("application.zig").Application;
const Sidebar = @import("sidebar.zig").Sidebar;
const CommandPalette = @import("command_palette.zig").CommandPalette;
const NewTabPicker = @import("new_tab_picker.zig").NewTabPicker;
const SessionWidget = @import("session.zig").SessionWidget;
const DashboardView = @import("view_dashboard.zig").DashboardView;
const RunsView = @import("view_runs.zig").RunsView;
const RunInspectView = @import("view_run_inspect.zig").RunInspectView;
const WorkflowsView = @import("view_workflows.zig").WorkflowsView;
const JJHubWorkflowsView = @import("view_jjhub_workflows.zig").JJHubWorkflowsView;
const ApprovalsView = @import("view_approvals.zig").ApprovalsView;
const TicketsView = @import("view_tickets.zig").TicketsView;
const ChangesView = @import("view_changes.zig").ChangesView;
const IssuesView = @import("view_issues.zig").IssuesView;
const LandingsView = @import("view_landings.zig").LandingsView;
const AgentsView = @import("view_agents.zig").AgentsView;
const PromptsView = @import("view_prompts.zig").PromptsView;
const ScoresView = @import("view_scores.zig").ScoresView;
const MemoryView = @import("view_memory.zig").MemoryView;
const TriggersView = @import("view_triggers.zig").TriggersView;
const VCSDashboardView = @import("view_vcs_dashboard.zig").VCSDashboardView;

const log = std.log.scoped(.smithers_gtk_window);

pub const MainWindow = extern struct {
    const Self = @This();

    parent_instance: Parent,
    pub const Parent = adw.ApplicationWindow;
    pub const getGObjectType = gobject.ext.defineClass(Self, .{
        .name = "SmithersMainWindow",
        .classInit = &Class.init,
        .parent_class = &Class.parent,
        .private = .{ .Type = Private, .offset = &Private.offset },
    });

    pub const Nav = enum {
        welcome,
        dashboard,
        vcs_dashboard,
        workflows,
        jjhub_workflows,
        runs,
        run_inspect,
        approvals,
        tickets,
        changes,
        issues,
        landings,
        agents,
        prompts,
        scores,
        memory,
        triggers,
        workspaces,
        settings,
        inspector,
        session,
    };

    const Private = struct {
        app: *Application = undefined,
        toast_overlay: *adw.ToastOverlay = undefined,
        split_view: *adw.NavigationSplitView = undefined,
        sidebar: *Sidebar = undefined,
        stack: *gtk.Stack = undefined,
        title_label: *gtk.Label = undefined,
        workspace_entry: *gtk.Entry = undefined,

        workspaces_box: *gtk.Box = undefined,
        settings_box: *gtk.Box = undefined,

        dashboard_view: *DashboardView = undefined,
        runs_view: *RunsView = undefined,
        run_inspect_view: *RunInspectView = undefined,
        workflows_view: *WorkflowsView = undefined,
        jjhub_workflows_view: *JJHubWorkflowsView = undefined,
        approvals_view: *ApprovalsView = undefined,
        tickets_view: *TicketsView = undefined,
        changes_view: *ChangesView = undefined,
        issues_view: *IssuesView = undefined,
        landings_view: *LandingsView = undefined,
        agents_view: *AgentsView = undefined,
        prompts_view: *PromptsView = undefined,
        scores_view: *ScoresView = undefined,
        memory_view: *MemoryView = undefined,
        triggers_view: *TriggersView = undefined,
        vcs_dashboard_view: *VCSDashboardView = undefined,

        command_palette: ?*CommandPalette = null,
        new_tab_picker: ?*NewTabPicker = null,

        workspace_handle: smithers.c.smithers_workspace_t = null,
        active_workspace: ?[]u8 = null,
        opening_workspace: bool = false,
        opening_session: bool = false,
        closing_workspace: bool = false,
        sidebar_hidden: bool = false,
        active_session_index: ?usize = null,
        visible: Nav = .welcome,
        workflows: std.ArrayList(models.Workflow) = .empty,
        runs: std.ArrayList(models.RunSummary) = .empty,
        approvals: std.ArrayList(models.Approval) = .empty,
        agents: std.ArrayList(models.Agent) = .empty,
        workspaces: std.ArrayList(models.Workspace) = .empty,
        sessions: std.ArrayList(*SessionWidget) = .empty,
        did_dispose: bool = false,

        pub var offset: c_int = 0;
    };

    pub fn new(application: *Application) !*Self {
        const self = gobject.ext.newInstance(Self, .{
            .application = application.as(gtk.Application),
        });
        errdefer self.unref();

        const priv = self.private();
        priv.* = .{ .app = application };
        try self.buildShell();
        try self.loadInitialWorkspace();
        return self;
    }

    pub fn allocator(self: *Self) std.mem.Allocator {
        return self.private().app.allocator();
    }

    pub fn app(self: *Self) *Application {
        return self.private().app;
    }

    pub fn tick(self: *Self) void {
        const priv = self.private();
        for (priv.sessions.items) |session| session.drainEvents() catch |err| logx.catchWarn(log, "session.drainEvents", err);
    }

    pub fn presentCommandPalette(self: *Self) void {
        const priv = self.private();
        if (priv.command_palette == null) {
            priv.command_palette = CommandPalette.new(self) catch |err| {
                logx.catchWarn(log, "CommandPalette.new", err);
                self.showToastFmt("Unable to open command palette: {}", .{err});
                return;
            };
        }
        logx.event(log, "command_palette_present", "", .{});
        priv.command_palette.?.present();
    }

    pub fn dismissCommandPalette(self: *Self) void {
        if (self.private().command_palette) |palette| palette.dismiss();
    }

    pub fn presentNewTabPicker(self: *Self) void {
        const priv = self.private();
        if (priv.new_tab_picker == null) {
            priv.new_tab_picker = NewTabPicker.new(self) catch |err| {
                logx.catchWarn(log, "NewTabPicker.new", err);
                self.showToastFmt("Unable to open new tab picker: {}", .{err});
                return;
            };
        }
        logx.event(log, "new_tab_picker_present", "", .{});
        priv.new_tab_picker.?.present();
    }

    pub fn showToast(self: *Self, title: []const u8) void {
        const alloc = self.allocator();
        const title_z = alloc.dupeZ(u8, title) catch |err| {
            logx.catchWarn(log, "showToast dupeZ", err);
            return;
        };
        defer alloc.free(title_z);
        const toast = adw.Toast.new(title_z.ptr);
        self.private().toast_overlay.addToast(toast);
    }

    pub fn showToastFmt(self: *Self, comptime fmt: []const u8, args: anytype) void {
        const alloc = self.allocator();
        const msg = std.fmt.allocPrint(alloc, fmt, args) catch |err| {
            logx.catchWarn(log, "showToastFmt allocPrint", err);
            return;
        };
        defer alloc.free(msg);
        self.showToast(msg);
    }

    pub fn openWorkspace(self: *Self, path: []const u8) !void {
        const alloc = self.allocator();
        const z = try alloc.dupeZ(u8, path);
        defer alloc.free(z);

        logx.event(log, "workspace_open", "path={s}", .{path});
        self.private().opening_workspace = true;
        defer self.private().opening_workspace = false;

        const ws = smithers.c.smithers_app_open_workspace(self.private().app.core(), z.ptr);
        if (ws == null) {
            log.err("smithers_app_open_workspace returned null path={s}", .{path});
            return error.OpenWorkspaceFailed;
        }
        errdefer smithers.c.smithers_app_close_workspace(self.private().app.core(), ws);

        try self.adoptWorkspace(path, ws);
    }

    pub fn workspaceOpenedFromCore(self: *Self, path: []const u8) bool {
        if (self.private().opening_workspace) return true;
        logx.event(log, "workspace_opened_from_core", "path={s}", .{path});
        self.adoptWorkspace(path, null) catch |err| {
            logx.catchWarn(log, "adoptWorkspace from core", err);
            self.showToastFmt("Workspace refresh failed: {}", .{err});
            return false;
        };
        return true;
    }

    pub fn closeWorkspace(self: *Self) void {
        const priv = self.private();
        logx.event(log, "workspace_close", "path={s}", .{priv.active_workspace orelse ""});
        if (priv.workspace_handle) |ws| {
            priv.workspace_handle = null;
            priv.closing_workspace = true;
            smithers.c.smithers_app_close_workspace(priv.app.core(), ws);
            priv.closing_workspace = false;
        }
        self.clearWorkspaceUi();
    }

    pub fn workspaceClosedFromCore(self: *Self) void {
        if (self.private().closing_workspace) return;
        logx.event(log, "workspace_closed_from_core", "", .{});
        self.clearWorkspaceUi();
    }

    fn adoptWorkspace(self: *Self, path: []const u8, handle: smithers.c.smithers_workspace_t) !void {
        const alloc = self.allocator();
        const owned_path = try alloc.dupe(u8, path);
        errdefer alloc.free(owned_path);

        if (self.private().workspace_handle) |old| {
            if (handle == null or old != handle.?) self.closeWorkspaceHandle();
        }
        self.closeAllSessions();

        self.private().workspace_handle = handle;
        if (self.private().active_workspace) |old| alloc.free(old);
        self.private().active_workspace = owned_path;
        self.private().sidebar.refresh();
        self.refreshAll() catch |err| {
            logx.catchWarn(log, "refreshAll after workspace open", err);
            self.showToast("Workspace opened, but some data could not be loaded");
        };
        self.showNav(.dashboard);
    }

    fn clearWorkspaceUi(self: *Self) void {
        const priv = self.private();
        const alloc = self.allocator();
        self.closeWorkspaceHandle();
        if (priv.active_workspace) |path| {
            alloc.free(path);
            priv.active_workspace = null;
        }
        self.closeAllSessions();
        models.clearList(models.Workflow, alloc, &priv.workflows);
        models.clearList(models.RunSummary, alloc, &priv.runs);
        models.clearList(models.Approval, alloc, &priv.approvals);
        models.clearList(models.Agent, alloc, &priv.agents);
        models.clearList(models.Workspace, alloc, &priv.workspaces);
        self.showNav(.welcome);
    }

    fn closeWorkspaceHandle(self: *Self) void {
        const priv = self.private();
        const ws = priv.workspace_handle orelse return;
        priv.workspace_handle = null;
        priv.closing_workspace = true;
        smithers.c.smithers_app_close_workspace(priv.app.core(), ws);
        priv.closing_workspace = false;
    }

    pub fn showNav(self: *Self, nav: Nav) void {
        const priv = self.private();
        if (priv.visible != nav) {
            log.info("nav change from={s} to={s}", .{ @tagName(priv.visible), @tagName(nav) });
        }
        priv.visible = nav;
        switch (nav) {
            .welcome => {
                self.setTitle("Welcome");
                priv.stack.setVisibleChildName("welcome");
            },
            .dashboard => {
                priv.dashboard_view.refresh();
                self.setTitle("Dashboard");
                priv.stack.setVisibleChildName("dashboard");
            },
            .vcs_dashboard => {
                priv.vcs_dashboard_view.refresh();
                self.setTitle("VCS Dashboard");
                priv.stack.setVisibleChildName("vcs-dashboard");
            },
            .workflows => {
                priv.workflows_view.refresh();
                self.setTitle("Workflows");
                priv.stack.setVisibleChildName("workflows");
            },
            .jjhub_workflows => {
                priv.jjhub_workflows_view.refresh();
                self.setTitle("JJHub Workflows");
                priv.stack.setVisibleChildName("jjhub-workflows");
            },
            .runs => {
                priv.runs_view.refresh();
                self.setTitle("Runs");
                priv.stack.setVisibleChildName("runs");
            },
            .run_inspect => {
                priv.run_inspect_view.refresh();
                self.setTitle("Run Inspector");
                priv.stack.setVisibleChildName("run-inspect");
            },
            .approvals => {
                priv.approvals_view.refresh();
                self.setTitle("Approvals");
                priv.stack.setVisibleChildName("approvals");
            },
            .tickets => {
                priv.tickets_view.refresh();
                self.setTitle("Tickets");
                priv.stack.setVisibleChildName("tickets");
            },
            .changes => {
                priv.changes_view.refresh();
                self.setTitle("Changes");
                priv.stack.setVisibleChildName("changes");
            },
            .issues => {
                priv.issues_view.refresh();
                self.setTitle("Issues");
                priv.stack.setVisibleChildName("issues");
            },
            .landings => {
                priv.landings_view.refresh();
                self.setTitle("Landings");
                priv.stack.setVisibleChildName("landings");
            },
            .agents => {
                priv.agents_view.refresh();
                self.setTitle("Agents");
                priv.stack.setVisibleChildName("agents");
            },
            .prompts => {
                priv.prompts_view.refresh();
                self.setTitle("Prompts");
                priv.stack.setVisibleChildName("prompts");
            },
            .scores => {
                priv.scores_view.refresh();
                self.setTitle("Scores");
                priv.stack.setVisibleChildName("scores");
            },
            .memory => {
                priv.memory_view.refresh();
                self.setTitle("Memory");
                priv.stack.setVisibleChildName("memory");
            },
            .triggers => {
                priv.triggers_view.refresh();
                self.setTitle("Triggers");
                priv.stack.setVisibleChildName("triggers");
            },
            .workspaces => {
                self.refreshWorkspacesPage() catch |err| {
                    logx.catchWarn(log, "refreshWorkspacesPage", err);
                    self.showToastFmt("Workspace refresh failed: {}", .{err});
                };
                self.setTitle("Workspaces");
                priv.stack.setVisibleChildName("workspaces");
            },
            .settings => {
                self.setTitle("Settings");
                priv.stack.setVisibleChildName("settings");
            },
            .inspector => {
                priv.run_inspect_view.refresh();
                self.setTitle("Run Inspector");
                priv.stack.setVisibleChildName("run-inspect");
            },
            .session => {},
        }
        priv.sidebar.refresh();
    }

    pub fn refreshVisible(self: *Self) void {
        self.showNav(self.private().visible);
    }

    pub fn sessionCount(self: *Self) usize {
        return self.private().sessions.items.len;
    }

    pub fn sessionAt(self: *Self, index: usize) ?*SessionWidget {
        const sessions = self.private().sessions.items;
        if (index >= sessions.len) return null;
        return sessions[index];
    }

    pub fn activeWorkspace(self: *Self) ?[]const u8 {
        return self.private().active_workspace;
    }

    pub fn isOpeningSession(self: *Self) bool {
        return self.private().opening_session;
    }

    pub fn focusSidebar(self: *Self) void {
        const priv = self.private();
        priv.sidebar_hidden = false;
        priv.split_view.setCollapsed(0);
        priv.split_view.setShowContent(0);
        _ = priv.sidebar.as(gtk.Widget).grabFocus();
    }

    pub fn focusContent(self: *Self) void {
        const priv = self.private();
        priv.split_view.setShowContent(1);
        _ = priv.stack.as(gtk.Widget).grabFocus();
    }

    pub fn toggleSidebar(self: *Self) void {
        const priv = self.private();
        if (priv.sidebar_hidden) {
            priv.sidebar_hidden = false;
            priv.split_view.setCollapsed(0);
            priv.split_view.setShowContent(1);
        } else {
            priv.sidebar_hidden = true;
            priv.split_view.setCollapsed(1);
            priv.split_view.setShowContent(1);
        }
    }

    pub fn cycleSession(self: *Self, offset: isize) void {
        const priv = self.private();
        const len = priv.sessions.items.len;
        if (len == 0) {
            self.showToast("No sessions");
            return;
        }
        const current = priv.active_session_index orelse 0;
        const next = @mod(@as(isize, @intCast(current)) + offset, @as(isize, @intCast(len)));
        self.showSession(@intCast(next));
    }

    pub fn openRecentWorkspace(self: *Self, index: usize) void {
        if (self.private().workspaces.items.len <= index) {
            self.loadWorkspaces() catch |err| {
                logx.catchWarn(log, "loadWorkspaces for openRecentWorkspace", err);
                self.showToastFmt("Workspace refresh failed: {}", .{err});
                return;
            };
        }
        if (index >= self.private().workspaces.items.len) {
            self.showToast("No recent workspace");
            return;
        }
        self.openWorkspace(self.private().workspaces.items[index].id) catch |err| {
            logx.catchWarn(log, "openWorkspace from recent", err);
            self.showToastFmt("Open workspace failed: {}", .{err});
        };
    }

    pub fn toggleFullscreen(self: *Self) void {
        const window = self.as(gtk.Window);
        if (window.isFullscreen() != 0) {
            window.unfullscreen();
        } else {
            window.fullscreen();
        }
    }

    pub fn openSession(
        self: *Self,
        kind: smithers.c.smithers_session_kind_e,
        target_id: ?[]const u8,
    ) !void {
        const workspace = self.private().active_workspace;
        logx.event(log, "session_open", "kind={d} target_id={s}", .{ kind, target_id orelse "" });
        self.private().opening_session = true;
        defer self.private().opening_session = false;
        const session = try SessionWidget.new(self.private().app, kind, workspace, target_id);
        errdefer session.unref();
        try self.appendSessionWidget(session);
    }

    pub fn adoptSessionHandle(self: *Self, handle: smithers.c.smithers_session_t) !bool {
        if (handle == null) return false;
        if (self.showSessionHandle(handle)) return true;

        const session = try SessionWidget.fromHandle(self.private().app, handle);
        errdefer session.unref();
        try self.appendSessionWidget(session);
        return true;
    }

    fn appendSessionWidget(self: *Self, session: *SessionWidget) !void {
        const next_index = self.private().sessions.items.len;
        const name = try std.fmt.allocPrintSentinel(self.allocator(), "session-{d}", .{next_index + 1}, 0);
        defer self.allocator().free(name);
        const title_z = try session.titleZ(self.allocator());
        defer self.allocator().free(title_z);

        try self.private().sessions.ensureUnusedCapacity(self.allocator(), 1);
        _ = session.ref();
        self.private().sessions.appendAssumeCapacity(session);

        _ = self.private().stack.addTitled(session.as(gtk.Widget), name.ptr, title_z.ptr);
        self.private().stack.setVisibleChild(session.as(gtk.Widget));
        self.private().visible = .session;
        self.private().active_session_index = next_index;
        self.setTitle(title_z);
        self.private().sidebar.refresh();
    }

    pub fn showSession(self: *Self, index: usize) void {
        if (index >= self.private().sessions.items.len) return;
        const session = self.private().sessions.items[index];
        self.private().stack.setVisibleChild(session.as(gtk.Widget));
        self.private().visible = .session;
        self.private().active_session_index = index;
        if (session.titleZ(self.allocator())) |title_z| {
            defer self.allocator().free(title_z);
            self.setTitle(title_z);
        } else |err| {
            logx.catchWarn(log, "session.titleZ", err);
            self.setTitle("Session");
        }
        self.private().sidebar.refresh();
    }

    pub fn showSessionHandle(self: *Self, handle: smithers.c.smithers_session_t) bool {
        if (handle == null) return false;
        for (self.private().sessions.items, 0..) |session, index| {
            if (session.handle() == handle) {
                self.showSession(index);
                return true;
            }
        }
        return false;
    }

    pub fn closeCurrentSession(self: *Self) void {
        const priv = self.private();
        if (priv.visible != .session) {
            self.as(gtk.Window).close();
            return;
        }
        const index = priv.active_session_index orelse {
            self.as(gtk.Window).close();
            return;
        };
        self.closeSession(index);
    }

    pub fn closeSessionHandle(self: *Self, handle: smithers.c.smithers_session_t) bool {
        if (handle == null) return false;
        for (self.private().sessions.items, 0..) |session, index| {
            if (session.handle() == handle) {
                self.closeSession(index);
                return true;
            }
        }
        return false;
    }

    pub fn closeSession(self: *Self, index: usize) void {
        const priv = self.private();
        if (index >= priv.sessions.items.len) return;

        logx.event(log, "session_close", "index={d}", .{index});
        const session = priv.sessions.orderedRemove(index);
        priv.stack.remove(session.as(gtk.Widget));
        session.unref();

        if (priv.sessions.items.len == 0) {
            priv.active_session_index = null;
            self.showNav(if (priv.active_workspace == null) .welcome else .dashboard);
            return;
        }

        const next_index = if (index >= priv.sessions.items.len) priv.sessions.items.len - 1 else index;
        self.showSession(next_index);
    }

    fn closeAllSessions(self: *Self) void {
        const priv = self.private();
        for (priv.sessions.items) |session| {
            priv.stack.remove(session.as(gtk.Widget));
            session.unref();
        }
        priv.sessions.clearRetainingCapacity();
        priv.active_session_index = null;
    }

    pub fn inspectRun(self: *Self, run_id: []const u8) void {
        logx.event(log, "inspect_run", "run_id={s}", .{run_id});
        self.openSession(smithers.c.SMITHERS_SESSION_KIND_RUN_INSPECT, run_id) catch |err| {
            logx.catchWarn(log, "openSession for inspectRun", err);
            self.showToastFmt("Run inspector failed: {}", .{err});
            self.private().run_inspect_view.setRun(run_id);
            self.showNav(.run_inspect);
        };
    }

    fn buildShell(self: *Self) !void {
        const priv = self.private();
        self.as(gtk.Window).setTitle("Smithers");
        self.as(gtk.Window).setDefaultSize(1180, 760);

        priv.toast_overlay = adw.ToastOverlay.new();
        priv.split_view = adw.NavigationSplitView.new();
        priv.split_view.setMinSidebarWidth(240);
        priv.split_view.setMaxSidebarWidth(360);
        priv.split_view.setSidebarWidthFraction(0.25);

        priv.sidebar = try Sidebar.new(self);
        const sidebar_page = adw.NavigationPage.new(priv.sidebar.as(gtk.Widget), "Smithers");
        priv.split_view.setSidebar(sidebar_page);

        const toolbar = adw.ToolbarView.new();
        const header = adw.HeaderBar.new();
        priv.title_label = ui.heading("Welcome");
        header.setTitleWidget(priv.title_label.as(gtk.Widget));

        const palette = ui.iconButton("system-search-symbolic", "Command palette");
        _ = gtk.Button.signals.clicked.connect(palette, *Self, paletteClicked, self, .{});
        header.packEnd(palette.as(gtk.Widget));

        const refresh = ui.iconButton("view-refresh-symbolic", "Refresh");
        _ = gtk.Button.signals.clicked.connect(refresh, *Self, refreshClicked, self, .{});
        header.packEnd(refresh.as(gtk.Widget));

        toolbar.addTopBar(header.as(gtk.Widget));
        priv.stack = gtk.Stack.new();
        priv.stack.setTransitionType(.crossfade);
        toolbar.setContent(priv.stack.as(gtk.Widget));
        const content_page = adw.NavigationPage.new(toolbar.as(gtk.Widget), "Smithers");
        priv.split_view.setContent(content_page);
        priv.toast_overlay.setChild(priv.split_view.as(gtk.Widget));
        self.as(adw.ApplicationWindow).setContent(priv.toast_overlay.as(gtk.Widget));

        try self.buildPages();
    }

    fn buildPages(self: *Self) !void {
        const priv = self.private();
        _ = priv.stack.addTitled(try self.buildWelcome(), "welcome", "Welcome");

        priv.dashboard_view = try DashboardView.new(self);
        _ = priv.stack.addTitled(priv.dashboard_view.as(gtk.Widget), "dashboard", "Dashboard");

        priv.vcs_dashboard_view = try VCSDashboardView.new(self);
        _ = priv.stack.addTitled(priv.vcs_dashboard_view.as(gtk.Widget), "vcs-dashboard", "VCS Dashboard");

        priv.workflows_view = try WorkflowsView.new(self);
        _ = priv.stack.addTitled(priv.workflows_view.as(gtk.Widget), "workflows", "Workflows");

        priv.jjhub_workflows_view = try JJHubWorkflowsView.new(self);
        _ = priv.stack.addTitled(priv.jjhub_workflows_view.as(gtk.Widget), "jjhub-workflows", "JJHub Workflows");

        priv.runs_view = try RunsView.new(self);
        _ = priv.stack.addTitled(priv.runs_view.as(gtk.Widget), "runs", "Runs");

        priv.run_inspect_view = try RunInspectView.new(self);
        _ = priv.stack.addTitled(priv.run_inspect_view.as(gtk.Widget), "run-inspect", "Run Inspector");

        priv.approvals_view = try ApprovalsView.new(self);
        _ = priv.stack.addTitled(priv.approvals_view.as(gtk.Widget), "approvals", "Approvals");

        priv.tickets_view = try TicketsView.new(self);
        _ = priv.stack.addTitled(priv.tickets_view.as(gtk.Widget), "tickets", "Tickets");

        priv.changes_view = try ChangesView.new(self);
        _ = priv.stack.addTitled(priv.changes_view.as(gtk.Widget), "changes", "Changes");

        priv.issues_view = try IssuesView.new(self);
        _ = priv.stack.addTitled(priv.issues_view.as(gtk.Widget), "issues", "Issues");

        priv.landings_view = try LandingsView.new(self);
        _ = priv.stack.addTitled(priv.landings_view.as(gtk.Widget), "landings", "Landings");

        priv.agents_view = try AgentsView.new(self);
        _ = priv.stack.addTitled(priv.agents_view.as(gtk.Widget), "agents", "Agents");

        priv.prompts_view = try PromptsView.new(self);
        _ = priv.stack.addTitled(priv.prompts_view.as(gtk.Widget), "prompts", "Prompts");

        priv.scores_view = try ScoresView.new(self);
        _ = priv.stack.addTitled(priv.scores_view.as(gtk.Widget), "scores", "Scores");

        priv.memory_view = try MemoryView.new(self);
        _ = priv.stack.addTitled(priv.memory_view.as(gtk.Widget), "memory", "Memory");

        priv.triggers_view = try TriggersView.new(self);
        _ = priv.stack.addTitled(priv.triggers_view.as(gtk.Widget), "triggers", "Triggers");

        priv.workspaces_box = gtk.Box.new(.vertical, 16);
        ui.margin(priv.workspaces_box.as(gtk.Widget), 24);
        _ = priv.stack.addTitled(ui.scrolled(priv.workspaces_box.as(gtk.Widget)).as(gtk.Widget), "workspaces", "Workspaces");

        priv.settings_box = gtk.Box.new(.vertical, 16);
        ui.margin(priv.settings_box.as(gtk.Widget), 24);
        try self.populateSettings();
        _ = priv.stack.addTitled(ui.scrolled(priv.settings_box.as(gtk.Widget)).as(gtk.Widget), "settings", "Settings");
    }

    fn buildWelcome(self: *Self) !*gtk.Widget {
        const alloc = self.allocator();

        const status = adw.StatusPage.new();
        status.setIconName("view-grid-symbolic");
        status.setTitle("Smithers");
        status.setDescription("Open a workspace to inspect workflows, runs, approvals, agents, and durable sessions.");
        status.as(gtk.Widget).setVexpand(1);
        status.as(gtk.Widget).setHexpand(1);

        const form = gtk.Box.new(.vertical, 10);
        form.as(gtk.Widget).setHalign(.center);
        form.as(gtk.Widget).setSizeRequest(420, -1);

        const path_row = gtk.Box.new(.horizontal, 8);
        const cwd = smithers.cwdResolve(alloc, null) catch try alloc.dupe(u8, ".");
        defer alloc.free(cwd);
        const cwd_z = try alloc.dupeZ(u8, cwd);
        defer alloc.free(cwd_z);

        self.private().workspace_entry = gtk.Entry.new();
        self.private().workspace_entry.as(gtk.Editable).setText(cwd_z.ptr);
        self.private().workspace_entry.setPlaceholderText("Workspace path");
        self.private().workspace_entry.as(gtk.Widget).setHexpand(1);
        path_row.append(self.private().workspace_entry.as(gtk.Widget));

        const open = ui.textButton("Open", true);
        _ = gtk.Button.signals.clicked.connect(open, *Self, openWorkspaceClicked, self, .{});
        path_row.append(open.as(gtk.Widget));
        form.append(path_row.as(gtk.Widget));

        const recent_button = ui.textButton("Recent workspaces", false);
        recent_button.as(gtk.Widget).addCssClass("link-button");
        recent_button.as(gtk.Widget).setHalign(.center);
        _ = gtk.Button.signals.clicked.connect(recent_button, *Self, workspacesClicked, self, .{});
        form.append(recent_button.as(gtk.Widget));

        status.setChild(form.as(gtk.Widget));
        return status.as(gtk.Widget);
    }

    fn loadInitialWorkspace(self: *Self) !void {
        const alloc = self.allocator();
        if (smithers.activeWorkspacePath(alloc, self.private().app.core())) |path| {
            defer alloc.free(path);
            if (path.len > 0) {
                log.info("initial workspace path={s}", .{path});
                self.private().active_workspace = try alloc.dupe(u8, path);
                try self.refreshAll();
                self.showNav(.dashboard);
                return;
            }
        } else |err| logx.catchDebug(log, "activeWorkspacePath", err);
        self.showNav(.welcome);
    }

    fn refreshAll(self: *Self) !void {
        try self.loadWorkflows();
        try self.loadRuns();
        try self.loadApprovals();
        try self.loadAgents();
        try self.loadWorkspaces();
    }

    fn loadWorkflows(self: *Self) !void {
        const alloc = self.allocator();
        log.info("rpc call method=listWorkflows", .{});
        const json = smithers.callJson(alloc, self.private().app.client(), "listWorkflows", "{}") catch |err| {
            logx.catchWarn(log, "rpc listWorkflows", err);
            return err;
        };
        defer alloc.free(json);
        const parsed = try models.parseWorkflows(alloc, json);
        models.clearList(models.Workflow, alloc, &self.private().workflows);
        self.private().workflows = parsed;
    }

    fn loadRuns(self: *Self) !void {
        const alloc = self.allocator();
        log.info("rpc call method=listRuns", .{});
        const json = smithers.callJson(alloc, self.private().app.client(), "listRuns", "{}") catch |err| {
            logx.catchWarn(log, "rpc listRuns", err);
            return err;
        };
        defer alloc.free(json);
        const parsed = try models.parseRuns(alloc, json);
        models.clearList(models.RunSummary, alloc, &self.private().runs);
        self.private().runs = parsed;
    }

    fn loadApprovals(self: *Self) !void {
        const alloc = self.allocator();
        log.info("rpc call method=listPendingApprovals", .{});
        const json = smithers.callJson(alloc, self.private().app.client(), "listPendingApprovals", "{}") catch |err| {
            logx.catchWarn(log, "rpc listPendingApprovals", err);
            return err;
        };
        defer alloc.free(json);
        const parsed = try models.parseApprovals(alloc, json);
        models.clearList(models.Approval, alloc, &self.private().approvals);
        self.private().approvals = parsed;
    }

    fn loadAgents(self: *Self) !void {
        const alloc = self.allocator();
        log.info("rpc call method=listAgents", .{});
        const json = smithers.callJson(alloc, self.private().app.client(), "listAgents", "{}") catch |err| {
            logx.catchWarn(log, "rpc listAgents", err);
            return err;
        };
        defer alloc.free(json);
        const parsed = try models.parseAgents(alloc, json);
        models.clearList(models.Agent, alloc, &self.private().agents);
        self.private().agents = parsed;
    }

    fn loadWorkspaces(self: *Self) !void {
        const alloc = self.allocator();
        log.info("rpc call method=listWorkspaces", .{});
        const json = smithers.callJson(alloc, self.private().app.client(), "listWorkspaces", "{}") catch |err| fallback: {
            logx.catchDebug(log, "rpc listWorkspaces (falling back to recent)", err);
            break :fallback try smithers.recentWorkspacesJson(alloc, self.private().app.core());
        };
        defer alloc.free(json);
        const parsed = try models.parseWorkspaces(alloc, json);
        models.clearList(models.Workspace, alloc, &self.private().workspaces);
        self.private().workspaces = parsed;
    }

    fn refreshWorkspacesPage(self: *Self) !void {
        try self.loadWorkspaces();
        const box = self.private().workspaces_box;
        ui.clearBox(box);
        box.append(ui.heading("Workspaces").as(gtk.Widget));
        box.append(ui.dim("Recent and JJHub workspaces known to Smithers.").as(gtk.Widget));

        const list = gtk.ListBox.new();
        list.as(gtk.Widget).addCssClass("boxed-list");
        list.setSelectionMode(.none);
        list.setShowSeparators(1);
        _ = gtk.ListBox.signals.row_activated.connect(list, *Self, workspaceRowActivated, self, .{});
        if (self.private().workspaces.items.len == 0) {
            list.append((try ui.row(self.allocator(), "folder-symbolic", "No recent workspaces", "Open a directory from the welcome screen.")).as(gtk.Widget));
        } else {
            for (self.private().workspaces.items, 0..) |workspace, index| {
                const subtitle = workspace.status orelse workspace.id;
                const row = try ui.row(self.allocator(), "folder-symbolic", workspace.name, subtitle);
                ui.setIndex(row.as(gobject.Object), index);
                list.append(row.as(gtk.Widget));
            }
        }
        box.append(list.as(gtk.Widget));
    }

    fn populateSettings(self: *Self) !void {
        const box = self.private().settings_box;
        ui.clearBox(box);
        box.append(ui.heading("Settings").as(gtk.Widget));
        box.append(ui.dim("Keyboard shortcuts").as(gtk.Widget));
        const list = gtk.ListBox.new();
        list.as(gtk.Widget).addCssClass("boxed-list");
        list.setSelectionMode(.none);
        list.setShowSeparators(1);
        list.append((try ui.row(self.allocator(), "system-search-symbolic", "Command Palette", "Ctrl+K")).as(gtk.Widget));
        list.append((try ui.row(self.allocator(), "tab-new-symbolic", "New Tab", "Ctrl+N or Ctrl+T")).as(gtk.Widget));
        list.append((try ui.row(self.allocator(), "window-close-symbolic", "Close Tab", "Ctrl+W")).as(gtk.Widget));
        list.append((try ui.row(self.allocator(), "view-refresh-symbolic", "Refresh Current View", "Toolbar refresh button")).as(gtk.Widget));
        box.append(list.as(gtk.Widget));
    }

    fn setTitle(self: *Self, text: [:0]const u8) void {
        self.private().title_label.setText(text.ptr);
    }

    fn paletteClicked(_: *gtk.Button, self: *Self) callconv(.c) void {
        self.presentCommandPalette();
    }

    fn refreshClicked(_: *gtk.Button, self: *Self) callconv(.c) void {
        self.refreshVisible();
    }

    fn workspacesClicked(_: *gtk.Button, self: *Self) callconv(.c) void {
        self.showNav(.workspaces);
    }

    fn openWorkspaceClicked(_: *gtk.Button, self: *Self) callconv(.c) void {
        const text = std.mem.span(self.private().workspace_entry.as(gtk.Editable).getText());
        self.openWorkspace(text) catch |err| {
            logx.catchWarn(log, "openWorkspace from entry", err);
            self.showToastFmt("Open workspace failed: {}", .{err});
        };
    }

    fn workspaceRowActivated(_: *gtk.ListBox, row: *gtk.ListBoxRow, self: *Self) callconv(.c) void {
        const index = ui.getIndex(row.as(gobject.Object)) orelse return;
        if (index >= self.private().workspaces.items.len) return;
        self.openWorkspace(self.private().workspaces.items[index].id) catch |err| {
            logx.catchWarn(log, "openWorkspace from row", err);
            self.showToastFmt("Open workspace failed: {}", .{err});
        };
    }

    fn dispose(self: *Self) callconv(.c) void {
        const priv = self.private();
        if (!priv.did_dispose) {
            priv.did_dispose = true;
            const alloc = self.allocator();
            if (priv.command_palette) |palette| {
                palette.unref();
                priv.command_palette = null;
            }
            if (priv.new_tab_picker) |picker| {
                picker.unref();
                priv.new_tab_picker = null;
            }
            if (priv.workspace_handle) |ws| {
                smithers.c.smithers_app_close_workspace(priv.app.core(), ws);
                priv.workspace_handle = null;
            }
            if (priv.active_workspace) |path| {
                alloc.free(path);
                priv.active_workspace = null;
            }
            models.clearList(models.Workflow, alloc, &priv.workflows);
            priv.workflows.deinit(alloc);
            models.clearList(models.RunSummary, alloc, &priv.runs);
            priv.runs.deinit(alloc);
            models.clearList(models.Approval, alloc, &priv.approvals);
            priv.approvals.deinit(alloc);
            models.clearList(models.Agent, alloc, &priv.agents);
            priv.agents.deinit(alloc);
            models.clearList(models.Workspace, alloc, &priv.workspaces);
            priv.workspaces.deinit(alloc);
            for (priv.sessions.items) |session| session.unref();
            priv.sessions.deinit(alloc);

            self.as(adw.ApplicationWindow).setContent(null);
        }
        gobject.Object.virtual_methods.dispose.call(Class.parent, self.as(Parent));
    }

    const C = Common(Self, Private);
    pub const as = C.as;
    pub const ref = C.ref;
    pub const refSink = C.refSink;
    pub const unref = C.unref;
    const private = C.private;

    pub const Class = extern struct {
        parent_class: Parent.Class,
        var parent: *Parent.Class = undefined;
        pub const Instance = Self;

        fn init(class: *Class) callconv(.c) void {
            gobject.Object.virtual_methods.dispose.implement(class, &dispose);
        }

        pub const as = C.Class.as;
    };
};
