import { For } from 'solid-js';
import type { ProfileSummary } from '../stores/profile';
import { formatProfileListeningTime } from '../stores/profile';

type BadgeKey = 'listening' | 'songs' | 'artists' | 'days' | 'currentStreak' | 'longestStreak';

interface BadgeDef {
  key: BadgeKey;
  label: string;
  path: string;
}

const BADGES: BadgeDef[] = [
  {
    key: 'listening',
    label: 'Listening time',
    path: 'M 60.0 11.0 C 66.5 11.0 72.4 22.1 79.5 26.2 C 86.6 30.3 99.2 29.9 102.4 35.5 C 105.7 41.1 99.0 51.8 99.0 60.0 C 99.0 68.2 105.7 78.9 102.4 84.5 C 99.2 90.1 86.6 89.7 79.5 93.8 C 72.4 97.9 66.5 109.0 60.0 109.0 C 53.5 109.0 47.6 97.9 40.5 93.8 C 33.4 89.7 20.8 90.1 17.6 84.5 C 14.3 78.9 21.0 68.2 21.0 60.0 C 21.0 51.8 14.3 41.1 17.6 35.5 C 20.8 29.9 33.4 30.3 40.5 26.2 C 47.6 22.1 53.5 11.0 60.0 11.0 Z',
  },
  {
    key: 'songs',
    label: 'Songs played',
    path: 'M 60.0 9.0 C 68.5 9.0 77.0 26.0 85.5 34.5 C 94.0 43.0 111.0 51.5 111.0 60.0 C 111.0 68.5 94.0 77.0 85.5 85.5 C 77.0 94.0 68.5 111.0 60.0 111.0 C 51.5 111.0 43.0 94.0 34.5 85.5 C 26.0 77.0 9.0 68.5 9.0 60.0 C 9.0 51.5 26.0 43.0 34.5 34.5 C 43.0 26.0 51.5 9.0 60.0 9.0 Z',
  },
  {
    key: 'artists',
    label: 'Artists played',
    path: 'M 60.0 11.0 C 65.8 11.0 71.0 20.9 77.4 24.0 C 83.7 27.0 94.7 24.9 98.3 29.4 C 101.9 34.0 97.4 44.2 99.0 51.1 C 100.6 58.0 109.1 65.3 107.8 70.9 C 106.5 76.5 95.7 79.4 91.3 84.9 C 86.9 90.5 86.5 101.6 81.3 104.1 C 76.0 106.7 67.1 100.0 60.0 100.0 C 52.9 100.0 44.0 106.7 38.7 104.1 C 33.5 101.6 33.1 90.5 28.7 84.9 C 24.3 79.4 13.5 76.5 12.2 70.9 C 10.9 65.3 19.4 58.0 21.0 51.1 C 22.6 44.2 18.1 34.0 21.7 29.4 C 25.3 24.9 36.3 27.0 42.6 24.0 C 49.0 20.9 54.2 11.0 60.0 11.0 Z',
  },
  {
    key: 'days',
    label: 'Listening days',
    path: 'M 60.0 12.0 C 65.2 12.0 70.0 19.8 75.7 22.1 C 81.3 24.5 90.2 22.4 93.9 26.1 C 97.6 29.8 95.5 38.7 97.9 44.3 C 100.2 50.0 108.0 54.8 108.0 60.0 C 108.0 65.2 100.2 70.0 97.9 75.7 C 95.5 81.3 97.6 90.2 93.9 93.9 C 90.2 97.6 81.3 95.5 75.7 97.9 C 70.0 100.2 65.2 108.0 60.0 108.0 C 54.8 108.0 50.0 100.2 44.3 97.9 C 38.7 95.5 29.8 97.6 26.1 93.9 C 22.4 90.2 24.5 81.3 22.1 75.7 C 19.8 70.0 12.0 65.2 12.0 60.0 C 12.0 54.8 19.8 50.0 22.1 44.3 C 24.5 38.7 22.4 29.8 26.1 26.1 C 29.8 22.4 38.7 24.5 44.3 22.1 C 50.0 19.8 54.8 12.0 60.0 12.0 Z',
  },
  {
    key: 'currentStreak',
    label: 'Current streak',
    path: 'M 60.0 10.0 C 67.2 10.0 73.8 24.3 81.7 30.1 C 89.7 35.8 105.3 37.7 107.6 44.5 C 109.8 51.4 98.2 62.1 95.2 71.4 C 92.2 80.8 95.3 96.2 89.4 100.5 C 83.5 104.7 69.8 97.0 60.0 97.0 C 50.2 97.0 36.5 104.7 30.6 100.5 C 24.7 96.2 27.8 80.8 24.8 71.4 C 21.8 62.1 10.2 51.4 12.4 44.5 C 14.7 37.7 30.3 35.8 38.3 30.1 C 46.2 24.3 52.8 10.0 60.0 10.0 Z',
  },
  {
    key: 'longestStreak',
    label: 'Longest streak',
    path: 'M 84.0 18.4 C 90.2 22.0 93.2 31.6 97.2 38.5 C 101.2 45.4 108.0 52.8 108.0 60.0 C 108.0 67.2 101.2 74.6 97.2 81.5 C 93.2 88.4 90.2 98.0 84.0 101.6 C 77.8 105.2 68.0 103.0 60.0 103.0 C 52.0 103.0 42.2 105.2 36.0 101.6 C 29.8 98.0 26.8 88.4 22.8 81.5 C 18.8 74.6 12.0 67.2 12.0 60.0 C 12.0 52.8 18.8 45.4 22.8 38.5 C 26.8 31.6 29.8 22.0 36.0 18.4 C 42.2 14.8 52.0 17.0 60.0 17.0 C 68.0 17.0 77.8 14.8 84.0 18.4 Z',
  },
];

interface Props {
  summary: ProfileSummary;
  highlighted?: boolean;
}

export default function ProfileBadges(props: Props) {
  const badgeValue = (key: BadgeKey): string => {
    const s = props.summary;
    switch (key) {
      case 'listening':
        return formatProfileListeningTime(s.totalSeconds);
      case 'songs':
        return String(s.totalPlays);
      case 'artists':
        return String(s.artistsPlayed);
      case 'days':
        return String(s.listeningDays);
      case 'currentStreak':
        return String(s.currentStreak);
      case 'longestStreak':
        return String(s.longestStreak);
      default:
        return '0';
    }
  };

  const badgeEarned = (key: BadgeKey): boolean => {
    const s = props.summary;
    switch (key) {
      case 'listening':
        return s.totalSeconds >= 60;
      case 'songs':
        return s.totalPlays > 0;
      case 'artists':
        return s.artistsPlayed > 0;
      case 'days':
        return s.listeningDays > 0;
      case 'currentStreak':
        return s.currentStreak > 0;
      case 'longestStreak':
        return s.longestStreak > 0;
      default:
        return false;
    }
  };

  return (
    <section class="prof-steps" aria-labelledby="prof-steps-title">
      <h3 class="prof-steps-title" id="prof-steps-title" classList={{ 'is-highlight': Boolean(props.highlighted) }}>
        Your first steps
      </h3>
      <div class="prof-badges" id="prof-badges">
        <For each={BADGES}>
          {(badge) => (
            <div class="prof-badge-item">
              <span
                class="prof-badge"
                classList={{ 'is-earned': badgeEarned(badge.key) }}
                data-profile-badge={badge.key}
              >
                <svg
                  class="prof-badge-shape"
                  viewBox="0 0 120 120"
                  aria-hidden="true"
                >
                  <path d={badge.path} />
                </svg>
                <span class="prof-badge-value" data-profile-value={badge.key}>
                  {badgeValue(badge.key)}
                </span>
              </span>
              <span class="prof-badge-label">{badge.label}</span>
            </div>
          )}
        </For>
      </div>
    </section>
  );
}
