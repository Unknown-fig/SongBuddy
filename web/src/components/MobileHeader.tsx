import { Search, Settings } from 'lucide-solid';
import { navigate, openSearch, ui } from '../stores/ui';
import BrandMark from './BrandMark';

export default function MobileHeader() {
  return (
    <header class="mobile-header">
      <button type="button" class="brand brand-mobile" onClick={() => navigate('home')} aria-label="SongBuddy home">
        <BrandMark />
        <span class="brand-word">SongBuddy</span>
      </button>
      <div class="mobile-header-actions">
        <button
          type="button"
          class="mobile-header-btn"
          aria-label="Search"
          title="Search"
          onClick={() => openSearch({ focus: true })}
        >
          <Search size={20} />
        </button>
        <button
          type="button"
          class="mobile-header-btn"
          classList={{ active: ui.view() === 'settings' }}
          aria-label="Settings"
          title="Settings"
          onClick={() => navigate('settings')}
        >
          <Settings size={20} />
        </button>
      </div>
    </header>
  );
}
