use clap::{Subcommand, ValueEnum};

use super::app::AppScopeArg;

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum CanvasViewDetailArg {
    Overview,
    Layout,
    Full,
}

impl CanvasViewDetailArg {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Overview => "overview",
            Self::Layout => "layout",
            Self::Full => "full",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, ValueEnum)]
pub enum CanvasItemKindArg {
    Image,
    Html,
    Page,
    Document,
    Note,
    Audio,
    Video,
    #[value(name = "model3d")]
    Model3d,
    Compare,
}

impl CanvasItemKindArg {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Image => "image",
            Self::Html => "html",
            Self::Page => "page",
            Self::Document => "document",
            Self::Note => "note",
            Self::Audio => "audio",
            Self::Video => "video",
            Self::Model3d => "model3d",
            Self::Compare => "compare",
        }
    }
}

#[derive(Subcommand)]
#[allow(
    clippy::large_enum_variant,
    reason = "Clap command enums keep parsed options inline."
)]
pub enum CanvasAction {
    /// Focus the open canvas on a task, tab, or plan
    Focus {
        #[arg(long, conflicts_with_all = ["tab", "plan"])]
        task: Option<String>,
        #[arg(long = "tab", value_name = "TAB", conflicts_with_all = ["task", "plan"])]
        tab: Option<String>,
        #[arg(long, conflicts_with_all = ["task", "tab"])]
        plan: Option<String>,
    },
    /// Dim the canvas to a facet value such as area:layout
    Filter {
        #[arg(long)]
        facet: String,
    },
    /// Create a new collaborative Canvas board (domios.canvas/2)
    #[command(
        after_help = "Examples:\n  domios canvas create --title \"Design review\" --scope team --open\n  domios canvas create --title \"Moodboard\" --scope general --json"
    )]
    Create {
        /// Optional board display title
        #[arg(long, value_name = "TITLE")]
        title: Option<String>,
        /// Target board scope (tab, team, or general; defaults to caller's Team, General, or Tab)
        #[arg(long, value_enum, value_name = "SCOPE")]
        scope: Option<AppScopeArg>,
        /// Team ID when --scope team (defaults to the calling tab's team)
        #[arg(long, value_name = "ID")]
        team: Option<String>,
        /// Tab ID when --scope tab (defaults to the calling tab)
        #[arg(long, value_name = "ID")]
        tab: Option<String>,
        /// Show the created board in your existing Canvas app (launches one only if none runs in that scope)
        #[arg(long)]
        open: bool,
    },
    /// Show a board in your existing Canvas app, launching one only if none runs in that scope
    #[command(
        after_help = "Examples:\n  domios canvas open brd_1a2b3c4d\n  domios canvas open --scope team"
    )]
    Open {
        /// Optional board ID to focus in the Canvas app
        #[arg(value_name = "BOARD_ID")]
        board_id: Option<String>,
        /// Target app scope (tab, team, or general)
        #[arg(long, value_enum, value_name = "SCOPE")]
        scope: Option<AppScopeArg>,
        /// Team ID when --scope team (defaults to the calling tab's team)
        #[arg(long, value_name = "ID")]
        team: Option<String>,
        /// Tab ID when --scope tab (defaults to the calling tab)
        #[arg(long, value_name = "ID")]
        tab: Option<String>,
    },
    /// List Canvas boards visible in your scope
    #[command(
        after_help = "Examples:\n  domios canvas boards\n  domios canvas boards --scope team --json"
    )]
    Boards {
        /// Filter by board scope (tab, team, or general)
        #[arg(long, value_enum, value_name = "SCOPE")]
        scope: Option<AppScopeArg>,
        /// Filter by team ID
        #[arg(long, value_name = "ID")]
        team: Option<String>,
        /// Filter by tab ID
        #[arg(long, value_name = "ID")]
        tab: Option<String>,
    },
    /// Delete a board in your scope
    Delete {
        /// Canvas board ID
        #[arg(value_name = "BOARD_ID")]
        board_id: String,
    },
    /// Claim or resize a named region you own; regions are how a board is grouped
    #[command(
        after_help = "A new --name adds another region (one per group); the same name resizes it.\nAdd items to a group with `canvas add --region <NAME>`.\n\nExamples:\n  domios canvas region brd_1a2b3c4d --name Backend --w 960 --h 640\n  domios canvas region brd_1a2b3c4d --name UI --x 0 --y 0 --w 1200 --h 700"
    )]
    Region {
        /// Target Canvas board ID
        #[arg(value_name = "BOARD_ID")]
        board_id: String,
        /// Create a new region with this name
        #[arg(long, value_name = "NAME", conflicts_with_all = ["name", "id", "x", "y"])]
        create: Option<String>,
        /// Place the new region relative to an existing region
        #[arg(
            long,
            value_name = "RELATION",
            requires = "create",
            conflicts_with = "line"
        )]
        place: Option<String>,
        /// Place the new region using a VFL line
        #[arg(
            long,
            value_name = "VFL",
            requires = "create",
            conflicts_with = "place",
            allow_hyphen_values = true
        )]
        line: Option<String>,
        /// Display name for your region (defaults to your tab title)
        #[arg(long, value_name = "NAME")]
        name: Option<String>,
        /// Existing region ID to resize or rename
        #[arg(long, value_name = "ID")]
        id: Option<String>,
        /// Region X coordinate in canvas pixels (omit to auto-place)
        #[arg(long, value_name = "N", allow_hyphen_values = true)]
        x: Option<f64>,
        /// Region Y coordinate in canvas pixels (omit to auto-place)
        #[arg(long, value_name = "N", allow_hyphen_values = true)]
        y: Option<f64>,
        /// Region width in canvas pixels
        #[arg(long, value_name = "N")]
        w: Option<f64>,
        /// Region height in canvas pixels
        #[arg(long, value_name = "N")]
        h: Option<f64>,
        /// Optional optimistic-concurrency board revision check
        #[arg(long, alias = "expect-rev", value_name = "N")]
        revision: Option<u64>,
    },
    /// Solve and apply item or board-region layout constraints atomically
    #[command(
        after_help = "Examples:\n  domios canvas layout brd_1a2b3c4d --region backend --line 'grid(cols=3 gap=16 [a][b][c])' --dry-run\n  domios canvas layout brd_1a2b3c4d --board --frame 0,0,3200,800 --line 'H:|-[design]-80-[media]-|'\n  domios canvas layout brd_1a2b3c4d --region backend --reapply --force"
    )]
    Layout {
        /// Target Canvas board ID
        #[arg(value_name = "BOARD_ID")]
        board_id: String,
        /// Lay out items in this region
        #[arg(
            long,
            value_name = "ID",
            conflicts_with = "board",
            required_unless_present = "board"
        )]
        region: Option<String>,
        /// Lay out regions at board scope
        #[arg(long, conflicts_with = "region")]
        board: bool,
        /// Constraint line; repeat and interleave with --file
        #[arg(
            long,
            value_name = "VFL",
            allow_hyphen_values = true,
            conflicts_with = "reapply"
        )]
        line: Vec<String>,
        /// UTF-8 file of constraint lines; repeat and interleave with --line
        #[arg(long, value_name = "PATH", conflicts_with = "reapply")]
        file: Vec<String>,
        /// Board layout frame X,Y,W,H
        #[arg(
            long,
            value_name = "X,Y,W,H",
            allow_hyphen_values = true,
            requires = "board",
            conflicts_with = "reapply"
        )]
        frame: Option<String>,
        /// Default gap in canvas pixels
        #[arg(long, value_name = "N", conflicts_with = "reapply")]
        gap: Option<f64>,
        /// Make inter-item gaps equal
        #[arg(long, value_parser = ["equal"], conflicts_with = "reapply")]
        distribute: Option<String>,
        /// Preview before/after views and proposed operations without writing
        #[arg(long)]
        dry_run: bool,
        /// Solve the saved layout again
        #[arg(long)]
        reapply: bool,
        /// Reapply an overridden layout
        #[arg(long, requires = "reapply")]
        force: bool,
        /// Expected board revision (omit to fetch current revision first)
        #[arg(long = "expect-rev", alias = "revision", value_name = "N")]
        revision: Option<u64>,
    },
    /// Add an item to a Canvas board through the revisioned ops API
    #[command(
        after_help = "Examples:\n  domios canvas add brd_1a2b3c4d --kind note --title \"Summary\" --markdown \"**Ready**\"\n  domios canvas add brd_1a2b3c4d --kind image --src /abs/hero.png --region backend\n  domios canvas add brd_1a2b3c4d --kind compare --before /abs/a.png --after /abs/b.png --label \"V1 vs V2\""
    )]
    Add {
        /// Target Canvas board ID
        #[arg(value_name = "BOARD_ID")]
        board_id: String,
        /// Item kind (image, html, page, document, note, audio, video, model3d, compare)
        #[arg(long, value_enum, value_name = "KIND")]
        kind: CanvasItemKindArg,
        /// Optional stable item ID (1..=64 ASCII letters, digits, '_' or '-')
        #[arg(long, value_name = "ID")]
        id: Option<String>,
        /// Optional display title shown on the item card
        #[arg(long, value_name = "T")]
        title: Option<String>,
        /// Target region ID or name (agents default to their own first region, auto-claiming if needed)
        #[arg(long, value_name = "ID")]
        region: Option<String>,
        /// Absolute file path for image, page, document, audio, video, or model3d items
        #[arg(
            long,
            value_name = "ABS",
            conflicts_with_all = ["html", "markdown", "before", "after"]
        )]
        src: Option<String>,
        /// Sandboxed HTML markup for html items
        #[arg(
            long,
            value_name = "HTML",
            allow_hyphen_values = true,
            conflicts_with_all = ["src", "markdown", "before", "after"]
        )]
        html: Option<String>,
        /// Markdown body for note items
        #[arg(
            long,
            value_name = "MD",
            allow_hyphen_values = true,
            conflicts_with_all = ["src", "html", "before", "after"]
        )]
        markdown: Option<String>,
        /// Absolute before-image path for compare items (requires --after)
        #[arg(
            long,
            value_name = "ABS",
            requires = "after",
            conflicts_with_all = ["src", "html", "markdown"]
        )]
        before: Option<String>,
        /// Absolute after-image path for compare items (requires --before)
        #[arg(
            long,
            value_name = "ABS",
            requires = "before",
            conflicts_with_all = ["src", "html", "markdown"]
        )]
        after: Option<String>,
        /// Optional absolute poster image path for video or model3d items
        #[arg(long, value_name = "ABS")]
        poster: Option<String>,
        /// Optional initial animation clip name for model3d items
        #[arg(long, value_name = "NAME")]
        clip: Option<String>,
        /// Optional short label for media or compare items
        #[arg(long, value_name = "L")]
        label: Option<String>,
        /// Optional metadata line for media or compare items
        #[arg(long, value_name = "M")]
        meta: Option<String>,
        /// Item X coordinate in canvas pixels (provide together with --y)
        #[arg(long, value_name = "N", allow_hyphen_values = true)]
        x: Option<f64>,
        /// Item Y coordinate in canvas pixels (provide together with --x)
        #[arg(long, value_name = "N", allow_hyphen_values = true)]
        y: Option<f64>,
        /// Item width in canvas pixels
        #[arg(long, value_name = "N")]
        w: Option<f64>,
        /// Item height in canvas pixels
        #[arg(long, value_name = "N")]
        h: Option<f64>,
        /// Explicit text baseline offset in pixels from the top (note or text HTML)
        #[arg(long, value_name = "N")]
        baseline: Option<f64>,
        /// Expected board revision (omit to fetch current revision first)
        #[arg(long, value_name = "N")]
        revision: Option<u64>,
    },
    /// Move or resize an item on a Canvas board
    #[command(
        after_help = "Examples:\n  domios canvas move brd_1a2b3c4d item-1 --x 120 --y 80\n  domios canvas move brd_1a2b3c4d item-1 --x 120 --y 80 --w 640 --h 400 --revision 3"
    )]
    Move {
        /// Target Canvas board ID
        #[arg(value_name = "BOARD_ID")]
        board_id: String,
        /// Target item ID
        #[arg(value_name = "ITEM_ID")]
        item_id: String,
        /// New X coordinate in canvas pixels
        #[arg(long, value_name = "N", allow_hyphen_values = true)]
        x: f64,
        /// New Y coordinate in canvas pixels
        #[arg(long, value_name = "N", allow_hyphen_values = true)]
        y: f64,
        /// Optional new width in canvas pixels
        #[arg(long, value_name = "N")]
        w: Option<f64>,
        /// Optional new height in canvas pixels
        #[arg(long, value_name = "N")]
        h: Option<f64>,
        /// Replace the explicit text baseline offset in pixels
        #[arg(long, value_name = "N", conflicts_with = "clear_baseline")]
        baseline: Option<f64>,
        /// Clear the explicit text baseline
        #[arg(long)]
        clear_baseline: bool,
        /// Expected board revision (omit to fetch current revision first)
        #[arg(long, value_name = "N")]
        revision: Option<u64>,
    },
    /// Update an item's title or content on a Canvas board
    #[command(
        after_help = "Examples:\n  domios canvas update brd_1a2b3c4d note-1 --title \"Summary\" --markdown \"Updated text\"\n  domios canvas update brd_1a2b3c4d item-2 --src /abs/v2.png --revision 4"
    )]
    Update {
        /// Target Canvas board ID
        #[arg(value_name = "BOARD_ID")]
        board_id: String,
        /// Target item ID
        #[arg(value_name = "ITEM_ID")]
        item_id: String,
        /// Updated item title
        #[arg(long, value_name = "T")]
        title: Option<String>,
        /// Updated Markdown body for note items
        #[arg(
            long,
            value_name = "MD",
            allow_hyphen_values = true,
            conflicts_with_all = ["html", "src"]
        )]
        markdown: Option<String>,
        /// Updated sandboxed HTML body for html items
        #[arg(
            long,
            value_name = "HTML",
            allow_hyphen_values = true,
            conflicts_with_all = ["markdown", "src"]
        )]
        html: Option<String>,
        /// Updated absolute file path for src-backed items
        #[arg(long, value_name = "ABS", conflicts_with_all = ["markdown", "html"])]
        src: Option<String>,
        /// Replace the explicit text baseline offset in pixels
        #[arg(long, value_name = "N", conflicts_with = "clear_baseline")]
        baseline: Option<f64>,
        /// Clear the explicit text baseline
        #[arg(long)]
        clear_baseline: bool,
        /// Expected board revision (omit to fetch current revision first)
        #[arg(long, value_name = "N")]
        revision: Option<u64>,
    },
    /// Remove an item from a Canvas board
    #[command(
        after_help = "Examples:\n  domios canvas remove brd_1a2b3c4d item-1\n  domios canvas remove brd_1a2b3c4d item-1 --revision 4"
    )]
    Remove {
        /// Target Canvas board ID
        #[arg(value_name = "BOARD_ID")]
        board_id: String,
        /// Target item ID
        #[arg(value_name = "ITEM_ID")]
        item_id: String,
        /// Expected board revision (omit to fetch current revision first)
        #[arg(long, value_name = "N")]
        revision: Option<u64>,
    },
    /// List items and regions on a Canvas board
    #[command(
        after_help = "Examples:\n  domios canvas list brd_1a2b3c4d\n  domios canvas list brd_1a2b3c4d --region backend --json"
    )]
    List {
        /// Target Canvas board ID
        #[arg(value_name = "BOARD_ID")]
        board_id: String,
        /// Filter items by region ID
        #[arg(long, value_name = "ID")]
        region: Option<String>,
    },
    /// Render a spatial text map of a Canvas board with detail levels and windowing
    #[command(
        after_help = "Examples:\n  domios canvas view brd_1a2b3c4d\n  domios canvas view brd_1a2b3c4d --detail overview\n  domios canvas view brd_1a2b3c4d --detail layout --region backend\n  domios canvas view brd_1a2b3c4d --detail full --around note-1 --radius 600\n  domios canvas view brd_1a2b3c4d --rect 0,0,1200,800 --max-lines 40\n  domios canvas view brd_1a2b3c4d --page 2 --detail layout\n  domios canvas view brd_1a2b3c4d --expand c1"
    )]
    View {
        /// Target Canvas board ID
        #[arg(value_name = "BOARD_ID")]
        board_id: String,
        /// Detail level: overview (regions), layout (grid + legend), or full (content + owner + revision)
        #[arg(
            long,
            value_enum,
            default_value_t = CanvasViewDetailArg::Layout,
            value_name = "LEVEL"
        )]
        detail: CanvasViewDetailArg,
        /// Frame a named region (matches region ID or case-insensitive name)
        #[arg(long, value_name = "NAME", conflicts_with_all = ["around", "rect"])]
        region: Option<String>,
        /// Frame a square window centered on an item ID
        #[arg(long, value_name = "ITEM_ID", conflicts_with_all = ["region", "rect"])]
        around: Option<String>,
        /// Radius in canvas pixels around --around item (default: 800)
        #[arg(long, value_name = "PX", requires = "around")]
        radius: Option<f64>,
        /// Explicit world rectangle window as X,Y,W,H (negative X/Y allowed)
        #[arg(
            long,
            value_name = "X,Y,W,H",
            allow_hyphen_values = true,
            conflicts_with_all = ["region", "around"]
        )]
        rect: Option<String>,
        /// Expand a merged cluster ID (for example c1) into its bounding window
        #[arg(long, value_name = "CLUSTER_ID")]
        expand: Option<String>,
        /// 1-based spatial page index for exact disjoint pagination across items
        #[arg(long, value_name = "N")]
        page: Option<usize>,
        /// Strict maximum output lines (default: 60, minimum: 12); degrades detail instead of silent truncation
        #[arg(long = "max-lines", value_name = "N", default_value_t = 60)]
        max_lines: usize,
    },
    /// Export a Canvas board as a standalone domios.canvas/2 JSON file
    #[command(
        after_help = "Examples:\n  domios canvas export brd_1a2b3c4d --out /abs/design-review.canvas.json\n  domios canvas export brd_1a2b3c4d --out /abs/board.canvas.json --json"
    )]
    Export {
        /// Target Canvas board ID
        #[arg(value_name = "BOARD_ID")]
        board_id: String,
        /// Destination absolute path ending in .canvas.json
        #[arg(long, value_name = "ABS_PATH")]
        out: String,
    },
}
