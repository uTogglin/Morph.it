import { ConvertPathNode, type FileFormat, type FormatHandler } from "./FormatHandler.ts";
import { PriorityQueue } from './PriorityQueue.ts';
import { yieldToPage } from './utils/yield-to-page.ts';

interface QueueNode {
    index: number;
    /** f = gcost + heuristic — used for priority queue ordering */
    cost: number;
    /** g = actual cost from start — used for path result and logging */
    gcost: number;
    /** Parent search node — null for the start node */
    parent: QueueNode | null;
    /** The handler+format edge that led to this node (null for the start node) */
    edge: ConvertPathNode | null;
    /** Depth of this node in the search tree (0 for start) — avoids walking parent chain to get length */
    depth: number;
    /** Position in visit order when this node was enqueued — used to allow re-visiting */
    visitedBorder: number;
};
interface CategoryChangeCost {
    from: string;
    to: string;
    handler?: string; // Optional handler name to specify that this cost only applies when using a specific handler for the category change. If not specified, the cost applies to all handlers for that category change.
    cost: number;
};

interface CategoryAdaptiveCost {
    categories: string[]; // List of sequential categories
    cost: number; // Cost to apply when a conversion involves all of the specified categories in sequence.
}


// Parameters for pathfinding algorithm.
const DEPTH_COST: number = 1; // Base cost for each conversion step. Higher values will make the algorithm prefer shorter paths more strongly.
const DEFAULT_CATEGORY_CHANGE_COST : number = 0.6; // Default cost for category changes not specified in CATEGORY_CHANGE_COSTS
const LOSSY_COST_MULTIPLIER : number = 1.4; // Cost multiplier for lossy conversions. Higher values will make the algorithm prefer lossless conversions more strongly.
const HANDLER_PRIORITY_COST : number = 0.02; // Cost multiplier for handler priority. Higher values will make the algorithm prefer handlers with higher priority more strongly.
const FORMAT_PRIORITY_COST : number = 0.05; // Cost multiplier for format priority. Higher values will make the algorithm prefer formats with higher priority more strongly.

const LOG_FREQUENCY = 5000;
/** Let the page react (Cancel, repaint) after searching for this many milliseconds */
const YIELD_AFTER_MS = 30;
/** Check whether the target can still be reached first after this many iterations, so quick searches skip it */
const FIRST_REACH_CHECK = 250;
/** Hard cap on search iterations — avoids infinite hang when no route exists. */
const MAX_SEARCH_ITERATIONS = 200_000;

/** Takes the place of all steps that are known to fail in the queue, always last */
const DEAD_NODE: QueueNode = {index: -1, cost: Infinity, gcost: Infinity, parent: null, edge: null, depth: 0, visitedBorder: 0};

export interface Node {
    identifier: string;
    edges: Array<number>;
};

export interface Edge {
    from: {format: FileFormat, index: number};
    to: {format: FileFormat, index: number};
    handler: string;
    cost: number;
};

export interface DeadRoute {
    handler: string;
    from: string;
    to: string;
}

/** A step of the failed paths: whether the path up to here failed, and the steps after it */
interface DeadEndStep {
    failed: boolean;
    next: Map<string, DeadEndStep>;
}

export class TraversionGraph {
    private handlers: FormatHandler[] = [];
    private nodes: Node[] = [];
    private edges: Edge[] = [];
    /** Set to true by abortSearch() to cancel an in-progress searchPath call */
    private _searchAborted: boolean = false;
    // Path segments that have failed when attempted during the last run, as a tree of their steps
    private deadEnds: DeadEndStep = { failed: false, next: new Map() };

    /** Call this to cancel an in-progress searchPath (e.g. user clicked Cancel) */
    public abortSearch(): void {
        this._searchAborted = true;
    }
    private categoryChangeCosts: CategoryChangeCost[] = [
        {from: "image", to: "video", cost: 0.2}, // Almost lossless
        {from: "video", to: "image", cost: 0.4}, // Potentially lossy and more complex
        {from: "image", to: "audio", handler: "ffmpeg", cost: 100}, // FFMpeg can't convert images to audio
        {from: "audio", to: "image", handler: "ffmpeg", cost: 100}, // FFMpeg can't convert audio to images
        {from: "text", to: "audio", handler: "ffmpeg", cost: 100}, // FFMpeg can't convert text to audio
        {from: "audio", to: "text", handler: "ffmpeg", cost: 100}, // FFMpeg can't convert audio to text
        {from: "image", to: "audio", cost: 1.4}, // Extremely lossy
        {from: "audio", to: "image", cost: 1}, // Very lossy
        {from: "video", to: "audio", cost: 1.4}, // Might be lossy
        {from: "audio", to: "video", cost: 1}, // Might be lossy
        {from: "text", to: "image", cost: 0.5}, // Depends on the content and method, but can be relatively efficient for simple images
        {from: "image", to: "text", cost: 0.5}, // Depends on the content and method, but can be relatively efficient for simple images
        {from: "text", to: "audio", cost: 0.6}, // Somewhat lossy for anything that isn't speakable text
        {from: "document", to: "text", cost: 1}, // Often very lossy, loses rich formatting
    ];
    private categoryAdaptiveCosts: CategoryAdaptiveCost[] = [
        { categories: ["text", "image", "audio"], cost: 15 }, // Text to audio through an image is likely not what the user wants
        { categories: ["image", "video", "audio"], cost: 10000 }, // Converting from image to audio through video is especially lossy
        { categories: ["audio", "video", "image"], cost: 10000 }, // Converting from audio to image through video is especially lossy
        { categories: ["text", "image", "document"], cost: 1.2 }, // A picture of a page has no text left to select or edit
        { categories: ["text", "image", "archive"], cost: 1.2 }, // Same: the archive would hold only a picture of the page
    ];

    public addCategoryChangeCost(from: string, to: string, cost: number, handler?: string, updateIfExists: boolean = true) : boolean {
        if (this.hasCategoryChangeCost(from, to, handler)) {
            if (updateIfExists) {
                this.updateCategoryChangeCost(from, to, cost, handler)
                return true;
            }
            return false;
        }
        this.categoryChangeCosts.push({from, to, cost, handler: handler?.toLowerCase()});
        return true;
    }
    public removeCategoryChangeCost(from: string, to: string, handler?: string) : boolean {
        const initialLength = this.categoryChangeCosts.length;
        this.categoryChangeCosts = this.categoryChangeCosts.filter(c => !(c.from === from && c.to === to && c.handler === handler?.toLowerCase()));
        return this.categoryChangeCosts.length < initialLength;
    }
    public updateCategoryChangeCost(from: string, to: string, cost: number, handler?: string) {
        const costEntry = this.categoryChangeCosts.find(c => c.from === from && c.to === to && c.handler === handler?.toLowerCase());
        if (costEntry) costEntry.cost = cost;
        else this.addCategoryChangeCost(from, to, cost, handler);
    }
    public hasCategoryChangeCost(from: string, to: string, handler?: string) {
        return this.categoryChangeCosts.some(c => c.from === from && c.to === to && c.handler === handler?.toLowerCase());
    }


    public addCategoryAdaptiveCost(categories: string[], cost: number, updateIfExists: boolean = true) : boolean {
        if (this.hasCategoryAdaptiveCost(categories)) {
            if (updateIfExists) {
                this.updateCategoryAdaptiveCost(categories, cost);
                return true;
            }
            return false;
        }
        this.categoryAdaptiveCosts.push({categories, cost});
        return true;
    }
    public removeCategoryAdaptiveCost(categories: string[]) : boolean {
        const initialLength = this.categoryAdaptiveCosts.length;
        this.categoryAdaptiveCosts = this.categoryAdaptiveCosts.filter(c => !(c.categories.length === categories.length && c.categories.every((cat, index) => cat === categories[index])));
        return this.categoryAdaptiveCosts.length < initialLength;
    }
    public updateCategoryAdaptiveCost(categories: string[], cost: number) {
        const costEntry = this.categoryAdaptiveCosts.find(c => c.categories.length === categories.length && c.categories.every((cat, index) => cat === categories[index]));
        if (costEntry) costEntry.cost = cost;
        else this.addCategoryAdaptiveCost(categories, cost);
    }
    public hasCategoryAdaptiveCost(categories: string[]) {
        return this.categoryAdaptiveCosts.some(c => c.categories.length === categories.length && c.categories.every((cat, index) => cat === categories[index]));
    }

    public addDeadEndPath (pathFragment: ConvertPathNode[]) {
        let step = this.deadEnds;
        for (const node of pathFragment) {
            const key = TraversionGraph.stepKey(node.handler.name, node.format);
            let next = step.next.get(key);
            if (!next) step.next.set(key, next = { failed: false, next: new Map() });
            step = next;
        }
        step.failed = true;
    }
    public clearDeadEndPaths () {
        this.deadEnds = { failed: false, next: new Map() };
    }

    private static stepKey (handler: string, format: FileFormat): string {
        return `${handler}\0${format.mime}\0${format.format}`;
    }

    /**
     * Follows a path through the failed ones. Returns "failed" if it starts with one of them,
     * the step it ends at if longer ones start with it, or null if they have nothing in common.
     */
    private findDeadEndStep (node: QueueNode): DeadEndStep | "failed" | null {
        if (this.deadEnds.next.size === 0) return null;
        let step: DeadEndStep | undefined = this.deadEnds;
        for (const { handler, format } of TraversionGraph.reconstructPath(node)) {
            step = step.next.get(TraversionGraph.stepKey(handler.name, format));
            if (!step) return null;
            if (step.failed) return "failed";
        }
        return step;
    }

    /**
     * Marks the nodes that can still lead to the target. Closed nodes can't be visited
     * again in this search, so no path goes through them anymore.
     */
    private findUsefulNodes (toIndex: number, isClosed: (index: number) => boolean): Uint8Array {
        if (!this.reverseEdges) {
            const sources = this.nodes.map(() => new Set<number>());
            for (const e of this.edges) {
                if (isFinite(e.cost)) sources[e.to.index].add(e.from.index);
            }
            this.reverseEdges = sources.map(set => [...set]);
        }
        const useful = new Uint8Array(this.nodes.length);
        useful[toIndex] = 1;
        const pending = [toIndex];
        while (pending.length > 0) {
            for (const index of this.reverseEdges[pending.pop()!]) {
                if (useful[index] || isClosed(index)) continue;
                useful[index] = 1;
                pending.push(index);
            }
        }
        return useful;
    }

    /**
     * Initializes the traversion graph based on the supported formats and handlers. This should be called after all handlers have been registered and their supported formats have been cached in window.supportedFormatCache. The graph is built by creating nodes for each unique file format and edges for each possible conversion between formats based on the handlers' capabilities.
     * @param strictCategories If true, the algorithm will apply category change costs more strictly, even when formats share categories. This can lead to more accurate pathfinding at the cost of potentially longer paths and increased search time. If false, category change costs will only be applied when formats do not share any categories, allowing for more flexible pathfinding that may yield shorter paths but with less nuanced cost calculations.
     */
    /** Cached map of handler name → handler object for O(1) lookup */
    private handlerMap: Map<string, FormatHandler> = new Map();
    /** Cached map of handler-specific category change pairs */
    private handlerPairsCache: Map<string, Set<string>> | null = null;

    /**
     * Indexed category-change cost lookup.
     * Key: "fromCat->toCat", Value: array of {cost, handler?} entries.
     * Built once in init() to replace linear scans of categoryChangeCosts.
     */
    private categoryCostIndex: Map<string, Array<{cost: number, handler?: string}>> = new Map();

    private buildCategoryCostIndex(): void {
        this.categoryCostIndex.clear();
        for (const c of this.categoryChangeCosts) {
            const key = `${c.from}->${c.to}`;
            let arr = this.categoryCostIndex.get(key);
            if (!arr) { arr = []; this.categoryCostIndex.set(key, arr); }
            arr.push({ cost: c.cost, handler: c.handler });
        }
    }

    private getHandlerPairs(): Map<string, Set<string>> {
        if (!this.handlerPairsCache) {
            this.handlerPairsCache = new Map();
            for (const c of this.categoryChangeCosts) {
                if (!c.handler) continue;
                const key = `${c.from}->${c.to}`;
                const names = this.handlerPairsCache.get(key) ?? new Set();
                names.add(c.handler);
                this.handlerPairsCache.set(key, names);
            }
        }
        return this.handlerPairsCache;
    }

    /** Map from node identifier to index for O(1) lookup */
    private nodeIndexMap: Map<string, number> = new Map();
    /** For each node, the nodes with a step to it. Built by the first search that needs it. */
    private reverseEdges: number[][] | null = null;

    /**
     * Reconstructs the full path array from a QueueNode by walking parent pointers.
     * The start node's edge is the initial ConvertPathNode (e.g. the `from` node).
     */
    private static reconstructPath(node: QueueNode): ConvertPathNode[] {
        const path: ConvertPathNode[] = new Array(node.depth + 1);
        let current: QueueNode | null = node;
        let i = node.depth;
        while (current) {
            path[i--] = current.edge!;
            current = current.parent;
        }
        return path;
    }

    public init(supportedFormatCache: Map<string, FileFormat[]>, handlers: FormatHandler[], strictCategories: boolean = false, deadRoutes?: DeadRoute[]) {
        this.handlers = handlers;
        this.nodes.length = 0;
        this.edges.length = 0;
        this.handlerMap.clear();
        this.nodeIndexMap.clear();
        this.handlerPairsCache = null;
        this.reverseEdges = null;
        for (const h of handlers) this.handlerMap.set(h.name, h);

        console.log("Initializing traversion graph...");
        const startTime = performance.now();
        let handlerIndex = 0;
        supportedFormatCache.forEach((formats, handler) => {
            let fromIndices: Array<{format: FileFormat, index: number}> = [];
            let toIndices: Array<{format: FileFormat, index: number}> = [];
            formats.forEach(format => {
                const formatIdentifier = format.mime + `(${format.format})`;
                let index = this.nodeIndexMap.get(formatIdentifier);
                if (index === undefined) {
                    index = this.nodes.length;
                    this.nodes.push({
                        identifier: formatIdentifier,
                        edges: []
                    });
                    this.nodeIndexMap.set(formatIdentifier, index);
                }
                if (format.from) fromIndices.push({format, index});
                if (format.to) toIndices.push({format, index});
            });
            fromIndices.forEach(from => {
                toIndices.forEach(to => {
                    if (from.index === to.index) return; // No self-loops
                    this.edges.push({
                        from: from,
                        to: to,
                        handler: handler,
                        cost: this.costFunction(
                            from,
                            to,
                            strictCategories,
                            handler,
                            handlerIndex
                        )
                    });
                    this.nodes[from.index].edges.push(this.edges.length - 1);
                });
            });
            handlerIndex++;
        });
        // Build the indexed category cost map for O(1) lookups in costFunction
        this.buildCategoryCostIndex();
        // Precompute minimum costs for a tighter A* heuristic
        if (this.edges.length > 0) {
            this.minEdgeCost = this.edges.reduce((min, e) => Math.min(min, e.cost), Infinity);
        }
        if (this.categoryChangeCosts.length > 0) {
            this.minCategoryChangeCost = this.categoryChangeCosts.reduce((min, c) => Math.min(min, c.cost), Infinity);
        }
        // Mark known-dead edges with Infinity cost so the pathfinder never selects them
        if (deadRoutes && deadRoutes.length > 0) {
            const deadSet = new Set(deadRoutes.map(r => `${r.handler}\0${r.from}\0${r.to}`));
            let pruned = 0;
            for (const e of this.edges) {
                const fromId = `${e.from.format.mime}(${e.from.format.format})`;
                const toId = `${e.to.format.mime}(${e.to.format.format})`;
                if (deadSet.has(`${e.handler}\0${fromId}\0${toId}`)) {
                    e.cost = Infinity;
                    pruned++;
                }
            }
            if (pruned > 0) console.log(`Pruned ${pruned} known-dead edges from ${deadRoutes.length} dead route entries.`);
        }
        const endTime = performance.now();
        console.log(`Traversion graph initialized in ${(endTime - startTime).toFixed(2)} ms with ${this.nodes.length} nodes and ${this.edges.length} edges.`);
    }
    /**
     * Cost function for calculating the cost of converting from one format to another using a specific handler.
     */
    private costFunction(
        from: { format: FileFormat; index: number; },
        to: { format: FileFormat; index: number; },
        strictCategories: boolean,
        handler: string,
        handlerIndex: number
    ) {
        let cost = DEPTH_COST; // Base cost for each conversion step

        const handlerPairs = this.getHandlerPairs();
        const handlerLower = handler.toLowerCase();
        // The text of a PDF beats text made from pictures of its pages
        if (handlerLower === "pdftotext") return cost + (to.format.internal === "markdown" ? 1.1 : 0.1);

        // Sound that only passes through QOA loses quality
        if (handlerLower === "qoa-fu" && to.format.internal === "wav") cost += 1;

        // FFmpeg keeps the animation, while cheaper steps only take the first frame
        if (handlerLower === "ffmpeg" && from.format.mime === "image/gif" && to.format.mime === "image/webp") return cost;

        // Calculate category change cost using indexed map
        const fromCategory = from.format.category || from.format.mime.split("/")[0];
        const toCategory = to.format.category || to.format.mime.split("/")[0];
        if (fromCategory && toCategory) {
            const fromCategories = Array.isArray(fromCategory) ? fromCategory : [fromCategory];
            const toCategories = Array.isArray(toCategory) ? toCategory : [toCategory];
            if (strictCategories) {
                // Strict mode: every pair of different categories costs its
                // matching rules, or the default when no rule matches.
                for (const fc of fromCategories) {
                    for (const tc of toCategories) {
                        if (fc === tc) continue;
                        const rules = (this.categoryCostIndex.get(`${fc}->${tc}`) ?? [])
                            .filter(e => !e.handler || e.handler === handlerLower);
                        cost += rules.length
                            ? rules.reduce((sum, e) => sum + e.cost, 0)
                            : DEFAULT_CATEGORY_CHANGE_COST;
                    }
                }
            }
            else if (!fromCategories.some(c => toCategories.includes(c))) {
                // Non-strict mode: find the minimum matching cost via indexed lookup
                let minCost = Infinity;
                for (const fc of fromCategories) {
                    for (const tc of toCategories) {
                        const entries = this.categoryCostIndex.get(`${fc}->${tc}`);
                        if (!entries) continue;
                        for (const e of entries) {
                            if ((!e.handler && !handlerPairs.get(`${fc}->${tc}`)?.has(handlerLower))
                                || e.handler === handlerLower) {
                                if (e.cost < minCost) minCost = e.cost;
                            }
                        }
                    }
                }
                cost += minCost === Infinity ? DEFAULT_CATEGORY_CHANGE_COST : minCost;
            }
        }
        else if (fromCategory || toCategory) {
            // If one format has a category and the other doesn't, consider it a category change
            cost += DEFAULT_CATEGORY_CHANGE_COST;
        }

        // Add cost based on handler priority
        cost += HANDLER_PRIORITY_COST * handlerIndex;

        // Add cost based on format priority
        const handlerObj = this.handlerMap.get(handler);
        cost += FORMAT_PRIORITY_COST * (handlerObj?.supportedFormats?.findIndex(f => f.mime === to.format.mime) ?? 0);

        // Add cost multiplier for lossy conversions
        if (!to.format.lossless) cost *= LOSSY_COST_MULTIPLIER;

        return cost;
    }

    /**
     * Returns a copy of the graph data, including nodes, edges, category change costs, and category adaptive costs. This can be used for debugging, visualization, or analysis purposes. The returned data is a deep copy to prevent external modifications from affecting the internal state of the graph.
     */
    public getData() : {nodes: Node[], edges: Edge[], categoryChangeCosts: CategoryChangeCost[], categoryAdaptiveCosts: CategoryAdaptiveCost[]} {
        return {
            nodes: this.nodes.map(node => ({identifier: node.identifier, edges: [...node.edges]})),
            edges: this.edges.map(edge => ({
                from: {format: {...edge.from.format}, index: edge.from.index},
                to: {format: {...edge.to.format}, index: edge.to.index},
                handler: edge.handler,
                cost: edge.cost
            })),
            categoryChangeCosts: this.categoryChangeCosts.map(c => ({from: c.from, to: c.to, handler: c.handler, cost: c.cost})),
            categoryAdaptiveCosts: this.categoryAdaptiveCosts.map(c => ({categories: [...c.categories], cost: c.cost}))
        };
    }
    /**
     * @coverageIgnore
     */
    public print() {
        let output = "Nodes:\n";
        this.nodes.forEach((node, index) => {
            output += `${index}: ${node.identifier}\n`;
        });
        output += "Edges:\n";
        this.edges.forEach((edge, index) => {
            output += `${index}: ${edge.from.format.mime} -> ${edge.to.format.mime} (handler: ${edge.handler}, cost: ${edge.cost})\n`;
        });
        console.log(output);
    }

    private listeners: Array<(state: string, path: ConvertPathNode[]) => void> = [];
    public addPathEventListener(listener: (state: string, path: ConvertPathNode[]) => void) {
        this.listeners.push(listener);
    }
    public removePathEventListener(listener: (state: string, path: ConvertPathNode[]) => void) {
        const idx = this.listeners.indexOf(listener);
        if (idx >= 0) this.listeners.splice(idx, 1);
    }

    private dispatchEvent(state: string, path: ConvertPathNode[]) {
        this.listeners.forEach(l => l(state, path));
    }

    /** Precomputed minimum edge cost across the entire graph for tighter heuristic bounds */
    private minEdgeCost: number = DEPTH_COST;
    /** Precomputed minimum category-change cost for cross-category heuristic */
    private minCategoryChangeCost: number = DEFAULT_CATEGORY_CHANGE_COST;

    /**
     * A* heuristic: estimates minimum remaining cost from `current` to `target`.
     * Admissible: never overestimates (uses the minimum possible cost per step).
     * Uses precomputed minimum costs for tighter bounds, guiding A* to explore
     * fewer irrelevant nodes and find paths faster.
     */
    private heuristic(current: FileFormat, target: FileFormat): number {
        if (current.mime === target.mime && current.format === target.format) return 0;
        const currentCats = [current.category ?? current.mime.split("/")[0]].flat();
        const targetCats = [target.category ?? target.mime.split("/")[0]].flat();
        // Same category — at least one conversion step at minimum edge cost
        if (currentCats.some(c => targetCats.includes(c))) return this.minEdgeCost;
        // Different category — one step to bridge categories + the category change cost
        return this.minEdgeCost + this.minCategoryChangeCost;
    }

    /**
     * Finds the paths between two formats, best first.
     * @param shouldStop Asked now and then during long searches. Ends the search by returning true.
     */
    public async* searchPath(from: ConvertPathNode, to: ConvertPathNode, shouldStop?: () => boolean) : AsyncGenerator<ConvertPathNode[]> {
        // A* multi-path: uses heuristic for efficiency + visitedBorder for yielding multiple paths
        let queue: PriorityQueue<QueueNode> = new PriorityQueue<QueueNode>(
            1000,
            (a: QueueNode, b: QueueNode) => a.cost - b.cost
        );
        let visitedCount = 0;
        const fromIdentifier = from.format.mime + `(${from.format.format})`;
        const toIdentifier = to.format.mime + `(${to.format.format})`;
        let fromIndex = this.nodeIndexMap.get(fromIdentifier);
        let toIndex = this.nodeIndexMap.get(toIdentifier);
        if (fromIndex === undefined || toIndex === undefined) return []; // If either format is not in the graph, return empty array
        const toFormat = to.format;
        // Pictures of a PDF come from its pages, not from its text
        const skipsPdfText = toFormat.mime === "application/pdf" || [toFormat.category ?? toFormat.mime.split("/")[0]].flat()
            .some(c => c === "image" || c === "video");
        const h0 = this.heuristic(from.format, toFormat);
        // Position of each node in visit order, or -1. A visited node can only be visited
        // again by paths that were queued before its last visit, counted in `revisits`.
        const visitedAt = new Int32Array(this.nodes.length).fill(-1);
        const queued = new Uint32Array(this.nodes.length);
        const revisits = new Uint32Array(this.nodes.length);
        const isClosed = (index: number) => visitedAt[index] >= 0 && revisits[index] === 0;
        const pathNodes: ConvertPathNode[] = [];
        let nextReachCheck = FIRST_REACH_CHECK;
        // The estimate from each format to the target, and its categories as one string
        const formatInfo = new Map<FileFormat, { hcost: number, categories: string }>();
        queue.add({index: fromIndex, cost: h0, gcost: 0, parent: null, edge: from, depth: 0, visitedBorder: 0});
        queued[fromIndex]++;
        console.log(`Starting path search from ${from.format.mime}(${from.handler?.name}) to ${to.format.mime}(${to.handler?.name})`);
        let iterations = 0;
        let pathsFound = 0;
        this._searchAborted = false; // reset from any previous call
        let lastYield = performance.now();
        while (queue.size() > 0) {
            iterations++;

            // Keep the browser responsive
            if (iterations % 64 === 0 && performance.now() - lastYield > YIELD_AFTER_MS) {
                await yieldToPage();
                lastYield = performance.now();
                if (shouldStop?.()) {
                    console.log(`Path search stopped after ${iterations} iterations.`);
                    return;
                }
            }
            // Hard stop to prevent infinite hang when no route exists
            if (iterations > MAX_SEARCH_ITERATIONS) {
                console.warn(`searchPath exceeded ${MAX_SEARCH_ITERATIONS} iterations — aborting to prevent hang.`);
                return;
            }
            // User-requested abort (Cancel button)
            if (this._searchAborted) {
                console.log(`Path search aborted by user after ${iterations} iterations.`);
                return;
            }
            // Stop when nothing in the queue can lead to the target (anymore)
            if (iterations === nextReachCheck) {
                nextReachCheck *= 2;
                const useful = this.findUsefulNodes(toIndex, isClosed);
                if (!useful.some((isUseful, index) => isUseful && queued[index] > 0)) break;
            }
            // Get the node with the lowest cost
            let current = queue.poll()!;
            if (current === DEAD_NODE) break; // Only failed steps are left
            queued[current.index]--;

            // --- Visited check: allow re-visiting if node was queued before it was first visited ---
            const visitPos = visitedAt[current.index];
            if (visitPos >= 0) {
                if (visitPos < current.visitedBorder) {
                    if (this.listeners.length > 0) this.dispatchEvent("skipped", TraversionGraph.reconstructPath(current));
                    continue;
                }
                revisits[current.index]--;
            }
            // The path may have been queued before its first steps failed
            const deadEndStep = this.findDeadEndStep(current);

            if (current.index === toIndex) {
                if (deadEndStep === "failed") continue;
                // Reconstruct the full path from parent pointers
                const path = TraversionGraph.reconstructPath(current);
                // Return the path of handlers and formats to get from the input format to the output format
                const logString = `${iterations} with cost ${current.gcost.toFixed(3)}: ${path.map(p => p.handler.name + "(" + p.format.mime + ")").join(" → ")}`;
                console.log(`Found path at iteration ${logString}`);
                this.dispatchEvent("found", path);
                pathsFound++;
                yield path;
                lastYield = performance.now();
                continue;
            }

            // A page with just a media player holds nothing to convert further, so it
            // may only be the last step but one. Pages with a picture still get their turn.
            const isPlayerPage = current.edge?.handler.name === "htmlEmbed"
                && /^(audio|video)\//.test(current.parent?.edge?.format.mime ?? "");

            // Mark current node as visited
            if (!isPlayerPage) {
                visitedAt[current.index] = visitedCount++;
                revisits[current.index] = queued[current.index];
            }
            if (this.listeners.length > 0) this.dispatchEvent("searching", TraversionGraph.reconstructPath(current));

            const adaptiveCosts = new Map<string, number>();
            this.nodes[current.index].edges.forEach(edgeIndex => {
                let edge = this.edges[edgeIndex];
                if (isPlayerPage && (edge.to.index !== toIndex || edge.handler === "pandoc")) return;

                if (skipsPdfText && edge.handler === "pdfToText") return;

                // Multi-path: visited border check
                const visitPos = visitedAt[edge.to.index];
                if (visitPos >= 0 && visitPos < current.visitedBorder) return;

                // Paths share the node of a step, since long searches queue millions of them
                let childEdge = pathNodes[edgeIndex];
                if (!childEdge) {
                    const handler = this.handlerMap.get(edge.handler);
                    if (!handler) return; // If the handler for this edge is not found, skip it
                    childEdge = pathNodes[edgeIndex] = {handler: handler, format: edge.to.format};
                }
                // Failed steps stay in the queue without their path: what is in there decides between
                // paths of equal cost, and with that which paths come later
                if (edge.cost === Infinity || deadEndStep === "failed"
                    || deadEndStep?.next.get(TraversionGraph.stepKey(edge.handler, edge.to.format))?.failed) {
                    queue.add(DEAD_NODE);
                    return;
                }
                const childNode: QueueNode = {
                    index: edge.to.index,
                    cost: 0, // placeholder, set below
                    gcost: 0, // placeholder, set below
                    parent: current,
                    edge: childEdge,
                    depth: current.depth + 1,
                    visitedBorder: visitedCount
                };
                let info = formatInfo.get(edge.to.format);
                if (!info) {
                    const { category, mime } = edge.to.format;
                    info = { hcost: this.heuristic(edge.to.format, toFormat), categories: String(category || mime.split("/")[0]) };
                    formatInfo.set(edge.to.format, info);
                }
                // It depends only on the categories, which many steps from here share
                let adaptiveCost = adaptiveCosts.get(info.categories);
                if (adaptiveCost === undefined) {
                    adaptiveCost = this.calculateAdaptiveCostFromNode(childNode);
                    adaptiveCosts.set(info.categories, adaptiveCost);
                }
                const gcost = current.gcost + edge.cost + adaptiveCost;
                childNode.gcost = gcost;
                childNode.cost = gcost + info.hcost;
                queue.add(childNode);
                queued[edge.to.index]++;
            });
            if (iterations % LOG_FREQUENCY === 0) {
                console.log(`Still searching... Iterations: ${iterations}, Paths found: ${pathsFound}, Queue length: ${queue.size()}`);
                const statusEl = document.getElementById("convert-search-status");
                if (statusEl) statusEl.textContent = `Searching\u2026 (${iterations.toLocaleString()} steps explored)`;
            }
        }
        console.log(`Path search completed. Total iterations: ${iterations}, Total paths found: ${pathsFound}`);
    }

    /**
     * Calculates adaptive cost by walking the parent-pointer chain of a QueueNode.
     * Avoids allocating a full path array on every edge expansion.
     */
    private calculateAdaptiveCostFromNode(node: QueueNode): number {
        const pathLength = node.depth + 1;

        // --- Category adaptive cost: walk parent chain in reverse (already tail-first) ---
        // Build categories array in reverse order from parent chain for backward matching
        let cost = 0;
        if (this.categoryAdaptiveCosts.length > 0) {
            // Build categories in reverse (index 0 = last node in path, i.e. `node` itself)
            const reversedCats: (string | string[])[] = new Array(pathLength);
            let cur: QueueNode | null = node;
            let ri = 0;
            while (cur) {
                const edge = cur.edge!;
                const cat = edge.format.category || edge.format.mime.split("/")[0];
                reversedCats[ri++] = cat;
                cur = cur.parent;
            }

            // Whether the path, ignoring its last `skip` nodes, ends with the category sequence
            const endsWithSequence = (categories: string[], skip: number): boolean => {
                // pathPtr walks from `skip` (0 = last path node) upward = backward through path
                let pathPtr = skip, categoryPtr = categories.length - 1;
                while (pathPtr < pathLength) {
                    const cats = reversedCats[pathPtr];
                    const includes = Array.isArray(cats)
                        ? cats.includes(categories[categoryPtr])
                        : cats === categories[categoryPtr];
                    if (includes) {
                        categoryPtr--;
                        pathPtr++;

                        if (categoryPtr < 0) return true;
                    }
                    else {
                        const nextCat = categories[categoryPtr + 1];
                        if (categoryPtr + 1 < categories.length) {
                            const nextIncludes = Array.isArray(cats)
                                ? cats.includes(nextCat)
                                : cats === nextCat;
                            if (nextIncludes) {
                                pathPtr++;
                                continue;
                            }
                        }
                        return false;
                    }
                }
                return false;
            };
            // Costs accumulate along the path, so charge a sequence only on the
            // step that completes it, not again on every later step.
            this.categoryAdaptiveCosts.forEach(c => {
                if (endsWithSequence(c.categories, 0) && !endsWithSequence(c.categories, 1)) cost += c.cost;
            });
        }
        return cost;
    }

}
