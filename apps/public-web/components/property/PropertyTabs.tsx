"use client";

import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";

export type PropertyTab = { id: string; label: string; content: ReactNode };

/**
 * Accessible tabs for the property panel. Every panel stays mounted (just
 * hidden) so switching is instant and nothing refetches.
 */
export default function PropertyTabs({ tabs }: { tabs: PropertyTab[] }) {
  const [selected, setSelected] = useState(tabs[0]?.id);
  const baseId = useId();
  const buttonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const activeId = tabs.some((tab) => tab.id === selected) ? selected : tabs[0]?.id;

  const select = (index: number) => {
    const tab = tabs[(index + tabs.length) % tabs.length];
    setSelected(tab.id);
    buttonRefs.current[tab.id]?.focus();
  };

  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (event.key === "ArrowRight") select(index + 1);
    else if (event.key === "ArrowLeft") select(index - 1);
    else if (event.key === "Home") select(0);
    else if (event.key === "End") select(tabs.length - 1);
    else return;
    event.preventDefault();
  };

  if (tabs.length === 0) return null;

  return (
    <div>
      <div
        role="tablist"
        aria-label="Report sections"
        className="-mx-4 flex gap-1 overflow-x-auto border-b border-line px-4 [scrollbar-width:none]"
      >
        {tabs.map((tab, index) => {
          const isActive = tab.id === activeId;
          return (
            <button
              key={tab.id}
              ref={(el) => {
                buttonRefs.current[tab.id] = el;
              }}
              type="button"
              role="tab"
              id={`${baseId}-tab-${tab.id}`}
              aria-selected={isActive}
              aria-controls={`${baseId}-panel-${tab.id}`}
              tabIndex={isActive ? 0 : -1}
              onClick={() => setSelected(tab.id)}
              onKeyDown={(event) => onKeyDown(event, index)}
              className={`-mb-px shrink-0 border-b-2 px-2.5 py-2 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-brand ${
                isActive
                  ? "border-brand text-zinc-900 dark:text-white"
                  : "border-transparent text-muted hover:text-zinc-900 dark:hover:text-white"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </div>
      {tabs.map((tab) => (
        <div
          key={tab.id}
          role="tabpanel"
          id={`${baseId}-panel-${tab.id}`}
          aria-labelledby={`${baseId}-tab-${tab.id}`}
          hidden={tab.id !== activeId}
          tabIndex={0}
          className="space-y-6 pt-4 focus-visible:outline-none"
        >
          {tab.content}
        </div>
      ))}
    </div>
  );
}
