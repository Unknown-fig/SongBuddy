import { For, type Component } from 'solid-js';
import { Dynamic } from 'solid-js/web';
import { House, LibraryBig, Radio, Search } from 'lucide-solid';
import type { ViewName } from '../types';
import { navigate, ui } from '../stores/ui';

interface NavItem {
  id: ViewName;
  label: string;
  icon: Component<{ size?: number | string; strokeWidth?: number }>;
}

const ITEMS: NavItem[] = [
  { id: 'home', label: 'Home', icon: House },
  { id: 'search', label: 'Search', icon: Search },
  { id: 'library', label: 'Library', icon: LibraryBig },
  { id: 'radio', label: 'Radio', icon: Radio },
];

export default function MobileNav() {
  const active = (id: ViewName) => {
    if (id === 'library') return ui.view() === 'library' || ui.view() === 'playlist';
    return ui.view() === id;
  };

  return (
    <nav class="mobile-nav" aria-label="Bottom navigation">
      <For each={ITEMS}>
        {(item) => (
          <button
            type="button"
            class="mobile-nav-item"
            classList={{ active: active(item.id) }}
            aria-label={item.label}
            aria-current={active(item.id) ? 'page' : undefined}
            onClick={() => navigate(item.id)}
          >
            <span class="mobile-nav-icon" aria-hidden="true">
              <Dynamic component={item.icon} size={21} />
            </span>
            <span class="mobile-nav-label">{item.label}</span>
          </button>
        )}
      </For>
    </nav>
  );
}
