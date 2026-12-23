"use client";

import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react";
import { AnimatePresence } from "motion/react";
import { Virtuoso, type VirtuosoHandle } from "react-virtuoso";
import type { InboxItem } from "@multica/core/types";
import type { InboxHierarchyRow } from "@multica/core/inbox/hierarchy";
import { ChevronDown, ChevronRight } from "@multica/ui/icons";
import { InboxParentContext } from "./inbox-parent-context";
import type { InboxView } from "./inbox-view";
import { InboxListItem } from "./inbox-list-item";
import { handleListArrowKey } from "./inbox-row-navigation";
import {
  V1AnimatedInboxRow,
  V1RowArrivalHighlight,
  V1_INBOX_PLAIN_MOTION_THRESHOLD,
  type V1RowArrivalMark,
} from "./v1-inbox-motion";
import { VirtuosoSeed, VIRTUOSO_SEED_COUNT } from "../../common/virtuoso-seed";
import { useRestoredScrollRef } from "../../platform";
import { useT } from "../../i18n";

export interface InboxListLiveMotion {
  allowExitRef: RefObject<boolean>;
  enterKeys: ReadonlySet<string>;
  arrivals: ReadonlyMap<string, V1RowArrivalMark>;
}

/** A heading shown above the row at index `at`, dividing the list in two. */
export interface InboxListSection {
  at: number;
  header: ReactNode;
}

/** Kept-in-place state for the open row after it leaves the live Inbox list. */
export interface InboxListKeptRow {
  itemId: string;
  label: string;
  settled: boolean;
}

// Sizing only (like the board's card estimate): the seed's trailing spacer
// and Virtuoso's defaultItemHeight share this value so the scroller's height
// is truthful from the first frame and a restored offset sticks. A row is
// two text lines (body + caption) plus py-2.
const INBOX_ROW_ESTIMATED_HEIGHT = 58;

/**
 * Scrollable, virtualized inbox notification list.
 *
 * Owns the scroll container so both the mobile and desktop layouts render an
 * identical scroller. Rows are virtualized via react-virtuoso so only the
 * visible window (plus a small overscan) is mounted — the notification list
 * can grow long and every row otherwise carries an avatar + hover card, so
 * mounting all of them inflates the tab-switch commit (MUL-4474).
 *
 * Virtualization changes exactly one thing: whether an off-screen row is in
 * the DOM. Selection, hover, archive, and scroll semantics are unchanged —
 * the row component and the callbacks are the same as the non-virtualized
 * list. `customScrollParent` keeps Virtuoso reading/writing the existing
 * `overflow-y-auto` element (same pattern as the issue-detail timeline), so
 * scroll position behaves exactly as before.
 *
 * Known virtualization tradeoff: keyboard Tab only reaches currently-mounted
 * rows; a keyboard-only user must scroll to bring off-screen rows into the
 * tab order. Arrow-key navigation (below) covers off-screen rows, because it
 * walks the data rather than the DOM.
 */
export function InboxList({
  items,
  section,
  view,
  selectedKey,
  keptRow,
  onLoadMore,
  loadingMore = false,
  loadMoreError = false,
  onSelect,
  onAction,
  emptyLabel,
  emptyAction,
  emptyContent,
  liveMotion,
  scrollRestoration = true,
  disableArrowKeys = false,
  virtuosoRef: externalVirtuosoRef,
  hierarchy,
}: {
  items: InboxItem[];
  /**
   * Nests sub-issue rows under their parents. `rows` replaces `items` as the
   * rendered list (a parent shown only for context has no inbox item), while
   * `items` stays the flat, selectable set in the same order.
   */
  hierarchy?: {
    rows: InboxHierarchyRow[];
    onToggleGroup: (row: InboxHierarchyRow) => void;
    onSelectIssue: (issueId: string) => void;
  };
  section?: InboxListSection;
  view: InboxView;
  selectedKey: string;
  /** Open row kept in place after auto-archive/snooze/filter drop (`keepOpenInboxRow`). */
  keptRow?: InboxListKeptRow | null;
  onLoadMore?: () => void;
  loadingMore?: boolean;
  loadMoreError?: boolean;
  onSelect: (item: InboxItem) => void;
  onAction: (id: string) => void;
  emptyLabel?: string;
  emptyAction?: ReactNode;
  /** Optional custom empty state (e.g. centered caught-up state above a bottom-docked Working shelf). */
  emptyContent?: ReactNode;
  /**
   * Enables smooth plain-DOM row enter/exit & arrival highlight motion when
   * the list is at or below `V1_INBOX_PLAIN_MOTION_THRESHOLD` items.
   */
  liveMotion?: InboxListLiveMotion;
  /**
   * Off for a preview rendered over another route, which must neither read
   * nor be captured as that route's `list` scroll offset.
   */
  scrollRestoration?: boolean;
  /**
   * Delegate Up/Down arrow navigation to an enclosing split list that spans
   * multiple sections (e.g. Multica 1.0 `Needs me` + `Working`).
   */
  disableArrowKeys?: boolean;
  /** Optional external Virtuoso handle so a parent list can scroll rows into view. */
  virtuosoRef?: RefObject<VirtuosoHandle | null>;
}) {
  const { t } = useT("inbox");
  // Virtuoso's `customScrollParent` wants the actual HTMLElement, not a ref.
  // A callback ref into state hands the element over once it mounts and
  // triggers the re-render that lets Virtuoso attach to it.
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  // Pull-based scroll restoration (MUL-4741): assign the saved offset at
  // ref-attach (the seed's estimate spacer gives the container a truthful
  // height on the first commit, so the assignment sticks pre-paint). The
  // Virtuoso reads its first range from that scroll position; see
  // board-column.tsx for why it gets no `initialScrollTop`.
  const restoreScrollRef = useRestoredScrollRef("list");
  const attachScrollEl = useCallback(
    (el: HTMLDivElement | null) => {
      setScrollEl(el);
      if (scrollRestoration) restoreScrollRef(el);
    },
    [restoreScrollRef, scrollRestoration],
  );
  const internalVirtuosoRef = useRef<VirtuosoHandle>(null);
  const virtuosoRef = externalVirtuosoRef ?? internalVirtuosoRef;
  const plainRowRefs = useRef(new Map<string, HTMLDivElement>());
  const isArchivedView = view === "archived";
  const usePlainMotion =
    Boolean(liveMotion) &&
    !hierarchy &&
    !isArchivedView &&
    items.length <= V1_INBOX_PLAIN_MOTION_THRESHOLD;

  const scrollPlainRowIntoView = useCallback(
    (index: number) => {
      const targetItem = items[index];
      if (!targetItem || !scrollEl) return;
      const rowKey = targetItem.issue_id ?? targetItem.id;
      const row = plainRowRefs.current.get(rowKey);
      if (!row) return;
      const scrollerRect = scrollEl.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      if (scrollerRect.height <= 0 || rowRect.height <= 0) return;
      if (rowRect.top < scrollerRect.top) {
        scrollEl.scrollTop += rowRect.top - scrollerRect.top;
      } else if (rowRect.bottom > scrollerRect.bottom) {
        scrollEl.scrollTop += rowRect.bottom - scrollerRect.bottom;
      }
    },
    [items, scrollEl],
  );

  // Keep `virtuosoRef.current.scrollIntoView({ index })` working for keyboard
  // stepping from a parent split list even while plain-DOM motion is active.
  useImperativeHandle(
    usePlainMotion ? virtuosoRef : null,
    () =>
      ({
        scrollIntoView: (location: number | { index: number }) => {
          const index = typeof location === "number" ? location : location.index;
          scrollPlainRowIntoView(index);
        },
      }) as VirtuosoHandle,
    [scrollPlainRowIntoView],
  );

  // Keyboard focus for the list lives on the scroll container, not on a row:
  // virtualization unmounts the row the user clicked as soon as it scrolls
  // out, and focus falling back to <body> would silently stop the next arrow
  // key from reaching this handler. `preventScroll` because focusing a box
  // scrolls every scrollable ancestor to reveal it, which on desktop shoves
  // the shell around (#3929).
  const focusList = useCallback(() => {
    scrollEl?.focus({ preventScroll: true });
  }, [scrollEl]);

  const selectItem = useCallback(
    (item: InboxItem) => {
      // Safari does not focus a clicked row control, so the container has to
      // be focused explicitly or the arrow keys would stay dead after a click.
      focusList();
      onSelect(item);
    },
    [focusList, onSelect],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (disableArrowKeys) return;
    handleListArrowKey(event, {
      keys: items.map((item) => item.issue_id ?? item.id),
      selectedKey,
      focusList,
      onStep: (index) => {
        // Virtuoso's own scrollIntoView, never the DOM element's: the target row
        // may not be mounted, and the native call scrolls ancestors too. It is a
        // no-op while the row is already fully visible, so a selection moving
        // inside the viewport does not scroll the list.
        // A hierarchy interleaves parent-context rows, so the row's position
        // in the rendered list differs from its position among the items.
        const target = items[index]!;
        const rowIndex = hierarchy
          ? hierarchy.rows.findIndex((row) => row.item?.id === target.id)
          : index;
        virtuosoRef.current?.scrollIntoView({ index: rowIndex < 0 ? index : rowIndex });
        onSelect(target);
      },
    });
  };

  const loadMore = useCallback(() => {
    if (!loadingMore && !loadMoreError) onLoadMore?.();
  }, [loadingMore, loadMoreError, onLoadMore]);
  // A collapsed parent shown only for context is a row without an item.
  const rowCount = hierarchy ? hierarchy.rows.length : items.length;
  useEffect(() => {
    if (rowCount === 0) loadMore();
  }, [rowCount, loadMore]);
  // Virtuoso remounts `components.Footer` whenever its identity changes, so
  // it is memoized to keep the load-more button's focus across renders.
  const Footer = useCallback(() => <>
    {isArchivedView && onLoadMore && (
      <div className="flex flex-col items-center gap-2 py-3">
        {loadMoreError && <p role="alert" className="text-caption text-destructive">{t(($) => $.errors.archived_load_failed)}</p>}
        <button type="button" disabled={loadingMore} onClick={onLoadMore}
          className="rounded-md px-3 py-2 text-caption text-muted-foreground hover:bg-accent/50 focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50">
          {loadingMore ? t(($) => $.list.loading_more) : loadMoreError ? t(($) => $.list.retry) : t(($) => $.list.load_more)}
        </button>
      </div>
    )}
  </>, [isArchivedView, onLoadMore, loadingMore, loadMoreError, t]);

  if (usePlainMotion && liveMotion) {
    return (
      <div
        ref={attachScrollEl}
        data-tab-scroll-root={scrollRestoration ? "list" : undefined}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        className="flex flex-1 min-h-0 flex-col overflow-x-hidden overflow-y-auto scrollbar-gutter-panel outline-none"
      >
        <div className={items.length > 0 ? "py-1" : undefined}>
          <AnimatePresence initial={false}>
            {items.flatMap((item, index) => {
              const rowKey = item.issue_id ?? item.id;
              const row = (
                <V1AnimatedInboxRow
                  key={rowKey}
                  enterAnimated={liveMotion.enterKeys.has(rowKey)}
                  allowExitRef={liveMotion.allowExitRef}
                  enterSlideY={4}
                  exitSlideY={4}
                  rowRef={(el) => {
                    if (el) plainRowRefs.current.set(rowKey, el);
                    else plainRowRefs.current.delete(rowKey);
                  }}
                >
                  <InboxListItem
                    item={item}
                    view={view}
                    isSelected={rowKey === selectedKey}
                    kept={keptRow?.itemId === item.id ? keptRow.label : null}
                    settled={keptRow?.itemId === item.id && keptRow.settled}
                    onClick={() => selectItem(item)}
                    onAction={() => onAction(item.id)}
                  />
                  <V1RowArrivalHighlight
                    arrival={liveMotion.arrivals.get(rowKey)}
                    tone="brand"
                  />
                </V1AnimatedInboxRow>
              );
              return index === section?.at ? [<div key="section-header">{section.header}</div>, row] : [row];
            })}
          </AnimatePresence>
        </div>
        {items.length === 0 && (
          emptyContent ? (
            <div className="flex flex-1 min-h-0 flex-col">{emptyContent}</div>
          ) : !onLoadMore ? (
            <div className="px-5 pt-3 pb-1.5 text-caption text-muted-foreground">
              <p>{emptyLabel ?? t(($) => $.list.empty)}</p>
              {emptyAction && <div className="mt-3">{emptyAction}</div>}
            </div>
          ) : null
        )}
      </div>
    );
  }

  if (rowCount === 0) {
    if (emptyContent) {
      return (
        <div className="flex flex-1 min-h-0 flex-col overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable]">
          {emptyContent}
        </div>
      );
    }
    return (
      <div className="flex-1 min-h-0 overflow-x-hidden overflow-y-auto [scrollbar-gutter:stable]">
        {/* On the column title's edge, like Chat's empty list. The detail
            pane beside it carries the large empty state. */}
        {!onLoadMore && <div className="px-5 pt-3 pb-1.5 text-caption text-muted-foreground">
          <p>
            {emptyLabel ??
              (isArchivedView
                ? t(($) => $.list.archived_empty)
                : t(($) => $.list.empty))}
          </p>
          {emptyAction && <div className="mt-3">{emptyAction}</div>}
        </div>}
        <div className="px-2"><Footer /></div>
      </div>
    );
  }

  if (hierarchy) {
    const computeRowKey = (_index: number, row: InboxHierarchyRow) => row.key;
    const rowContent = (_index: number, row: InboxHierarchyRow) => {
      const hasChildren = row.childCount > 0;
      return (
        <div
          className={row.depth > 0 ? "border-l border-surface-border pl-1" : undefined}
          style={{ marginLeft: Math.min(row.depth, 2) * 12 }}
        >
          <div className="flex min-w-0 items-center">
            {hasChildren ? (
              <button
                type="button"
                aria-expanded={!row.collapsed}
                aria-label={t(($) => row.collapsed ? $.hierarchy.expand : $.hierarchy.collapse, { title: row.issue?.title ?? row.item?.title })}
                onClick={() => hierarchy.onToggleGroup(row)}
                className="flex w-5 shrink-0 items-center justify-center self-stretch rounded-xs text-muted-foreground hover:bg-accent focus-visible:ring-1 focus-visible:ring-ring outline-none"
              >
                {row.collapsed ? <ChevronRight aria-hidden="true" className="size-3.5" /> : <ChevronDown aria-hidden="true" className="size-3.5" />}
              </button>
            ) : <span className="w-5 shrink-0" />}
            <div className="min-w-0 flex-1">
              {row.item ? (
                <InboxListItem
                  item={row.item}
                  view={view}
                  nested={row.depth > 0}
                  isSelected={(row.item.issue_id ?? row.item.id) === selectedKey}
                  kept={keptRow?.itemId === row.item.id ? keptRow.label : null}
                  settled={keptRow?.itemId === row.item.id && keptRow.settled}
                  onClick={() => selectItem(row.item!)}
                  onAction={() => onAction(row.item!.id)}
                />
              ) : row.issue ? (
                <InboxParentContext
                  issue={row.issue}
                  workspaceId={row.workspaceId}
                  isSelected={row.issue.id === selectedKey}
                  onClick={() => {
                    focusList();
                    hierarchy.onSelectIssue(row.issue!.id);
                  }}
                />
              ) : null}
            </div>
          </div>
          {hasChildren && (
            <p className="pb-1 pl-7 text-micro text-muted-foreground">
              {t(($) => $.hierarchy.child_updates, { count: row.childCount })}
              {!isArchivedView && row.unreadCount > 0 && (
                <> · {t(($) => $.hierarchy.unread, { count: row.unreadCount })}</>
              )}
            </p>
          )}
        </div>
      );
    };
    return (
      <div
        ref={attachScrollEl}
        data-tab-scroll-root={scrollRestoration ? "list" : undefined}
        tabIndex={-1}
        onKeyDown={handleKeyDown}
        className="flex-1 min-h-0 overflow-x-hidden overflow-y-auto scrollbar-gutter-panel outline-none"
      >
        <div className="py-1">
          {scrollEl ? (
            <Virtuoso
              ref={virtuosoRef}
              customScrollParent={scrollEl}
              data={hierarchy.rows}
              endReached={loadMore}
              computeItemKey={computeRowKey}
              initialItemCount={Math.min(hierarchy.rows.length, VIRTUOSO_SEED_COUNT)}
              defaultItemHeight={INBOX_ROW_ESTIMATED_HEIGHT}
              increaseViewportBy={{ top: 400, bottom: 400 }}
              itemContent={rowContent}
              components={{ Footer }}
            />
          ) : (
            <VirtuosoSeed
              data={hierarchy.rows}
              itemContent={rowContent}
              computeItemKey={computeRowKey}
              estimatedItemHeight={INBOX_ROW_ESTIMATED_HEIGHT}
            />
          )}
        </div>
      </div>
    );
  }

  const computeItemKey = (_index: number, item: InboxItem) => item.id;
  const itemContent = (index: number, item: InboxItem) => {
    const rowKey = item.issue_id ?? item.id;
    const row = (
      <div className="relative">
        <InboxListItem
          item={item}
          view={view}
          isSelected={rowKey === selectedKey}
          kept={keptRow?.itemId === item.id ? keptRow.label : null}
          settled={keptRow?.itemId === item.id && keptRow.settled}
          onClick={() => selectItem(item)}
          onAction={() => onAction(item.id)}
        />
        {liveMotion && (
          <V1RowArrivalHighlight
            arrival={liveMotion.arrivals.get(rowKey)}
            tone="brand"
          />
        )}
      </div>
    );
    return index === section?.at ? <>{section.header}{row}</> : row;
  };

  // While the callback ref hasn't handed the scroll element over yet (the first
  // render after a remount), seed a bounded slice of real rows so the list
  // never paints blank; once it's set, mount the Virtuoso with a matching
  // `initialItemCount` so the measurement frame keeps those rows (MUL-4750).
  return (
    <div
      ref={attachScrollEl}
      data-tab-scroll-root={scrollRestoration ? "list" : undefined}
      // Programmatically focusable only: the rows already carry their own tab
      // stops, so a tabbable container would just add a redundant one.
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      className="flex-1 min-h-0 overflow-x-hidden overflow-y-auto scrollbar-gutter-panel outline-none"
    >
      <div className="py-1">
        {scrollEl ? (
          <Virtuoso
            ref={virtuosoRef}
            customScrollParent={scrollEl}
            data={items}
            endReached={loadMore}
            computeItemKey={computeItemKey}
            initialItemCount={Math.min(items.length, VIRTUOSO_SEED_COUNT)}
            defaultItemHeight={INBOX_ROW_ESTIMATED_HEIGHT}
            increaseViewportBy={{ top: 400, bottom: 400 }}
            itemContent={itemContent}
            components={{ Footer }}
          />
        ) : (
          <VirtuosoSeed
            data={items}
            itemContent={itemContent}
            computeItemKey={computeItemKey}
            estimatedItemHeight={INBOX_ROW_ESTIMATED_HEIGHT}
          />
        )}
      </div>
    </div>
  );
}
