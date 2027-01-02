import type { Track } from '../types';

const FALLBACK_ROWS: Array<[string, string, string, string]> = [
  ['4NRXx6U8ABQ', 'Blinding Lights', 'The Weeknd', '3:20'],
  ['34Na4j8AVgA', 'Starboy', 'The Weeknd ft. Daft Punk', '3:50'],
  ['XXYlFuWEuKI', 'Save Your Tears', 'The Weeknd', '3:35'],
  ['yzTuBuRdAyA', 'The Hills', 'The Weeknd', '4:02'],
  ['KEI4qSrkPAs', "Can't Feel My Face", 'The Weeknd', '3:35'],
  ['qFLhGq0060w', 'I Feel It Coming', 'The Weeknd ft. Daft Punk', '4:29'],
  ['M4ZoCHID9GI', 'Call Out My Name', 'The Weeknd', '3:48'],
  ['waU75jdUnYw', 'Earned It', 'The Weeknd', '4:37'],
  ['TUVcZfQe-Kw', 'Levitating', 'Dua Lipa', '3:23'],
  ['oygrmJFKYZY', "Don't Start Now", 'Dua Lipa', '3:03'],
  ['k2qgadSvNyU', 'New Rules', 'Dua Lipa', '3:29'],
  ['kTJczUoc26U', 'STAY', 'The Kid LAROI, Justin Bieber', '2:21'],
  ['tQ0yjYUFKAE', 'Peaches', 'Justin Bieber ft. Daniel Caesar, Giveon', '3:18'],
  ['fRh_vgS2dFE', 'Sorry', 'Justin Bieber', '3:20'],
  ['oyEuk8j8imI', 'Love Yourself', 'Justin Bieber', '3:53'],
  ['0-7IHOXkiV8', 'Way Down We Go', 'KALEO', '3:39'],
  ['JGwWNGJdvx8', 'Shape of You', 'Ed Sheeran', '3:53'],
  ['2Vv-BfVoq4g', 'Perfect', 'Ed Sheeran', '4:23'],
  ['nSDgHBxUbVQ', 'Photograph', 'Ed Sheeran', '4:18'],
  ['lp-EO5I60KA', 'Thinking Out Loud', 'Ed Sheeran', '4:41'],
  ['orJSJGHjBLI', 'Bad Habits', 'Ed Sheeran', '3:51'],
  ['_NGQfFCFUn4', 'Afterglow', 'Ed Sheeran', '3:05'],
  ['e-ORhEE9VVg', 'Blank Space', 'Taylor Swift', '3:52'],
  ['nfWlot6h_JM', 'Shake It Off', 'Taylor Swift', '3:39'],
  ['b1kbLwvqugk', 'Anti-Hero', 'Taylor Swift', '3:20'],
  ['ic8j13piAhQ', 'Cruel Summer', 'Taylor Swift', '2:58'],
  ['3tmd-ClpJxA', 'Look What You Made Me Do', 'Taylor Swift', '3:31'],
  ['QcIy9NiNbmo', 'Bad Blood', 'Taylor Swift', '3:31'],
  ['_f4yoKJL7IQ', 'Hits Different', 'Taylor Swift', '3:54'],
  ['Sl6en1NPTYM', 'I Can Do It With A Broken Heart', 'Taylor Swift', '3:38'],
  ['QUwxKWT6m7U', 'Back To December', 'Taylor Swift', '4:53'],
  ['ko70cExuzZM', 'The Fate of Ophelia', 'Taylor Swift', '3:46'],
  ['DyDfgMOUjCI', 'bad guy', 'Billie Eilish', '3:14'],
  ['V1Pl8CzNzCw', 'lovely', 'Billie Eilish, Khalid', '3:20'],
  ['wXhTHyIgQ_U', 'Circles', 'Post Malone', '3:35'],
  ['ApXoWvfEYVU', 'Sunflower', 'Post Malone, Swae Lee', '2:38'],
  ['E07s5ZYygMg', 'Watermelon Sugar', 'Harry Styles', '2:54'],
  ['ZmDBbnmKpqQ', 'drivers license', 'Olivia Rodrigo', '4:02'],
  ['gl1aHhXnN1k', 'thank u, next', 'Ariana Grande', '3:27'],
  ['Pkh8UtuejGw', 'Señorita', 'Shawn Mendes, Camila Cabello', '3:11'],
  ['nfs8NYg7yQM', 'Attention', 'Charlie Puth', '3:28'],
  ['rYEDA3JcQqw', 'Rolling in the Deep', 'Adele', '3:48'],
  ['hLQl3WQQoQ0', 'Someone Like You', 'Adele', '4:45'],
  ['U3ASj1L6_sY', 'Easy On Me', 'Adele', '3:44'],
  ['yKNxeF4KMsY', 'Yellow', 'Coldplay', '4:26'],
  ['dvgZkm1xWPE', 'Viva La Vida', 'Coldplay', '4:02'],
  ['1G4isv_Fylg', 'Paradise', 'Coldplay', '4:21'],
  ['7wtfhZwyrcc', 'Believer', 'Imagine Dragons', '3:24'],
  ['fKopy74weus', 'Thunder', 'Imagine Dragons', '3:07'],
  ['09R8_2nJtjg', 'Sugar', 'Maroon 5', '3:55'],
  ['SlPhMPnQ58k', 'Memories', 'Maroon 5', '3:09'],
  ['hT_nvWreIhg', 'Counting Stars', 'OneRepublic', '4:17'],
  ['ZSM3w1v-A_Y', 'Apologize', 'OneRepublic', '3:28'],
  ['LjhCEhWiKXk', 'Just The Way You Are', 'Bruno Mars', '3:40'],
  ['OPf0YbXqDm0', 'Uptown Funk', 'Mark Ronson ft. Bruno Mars', '4:30'],
  ['QGJuMBdaqIw', 'Firework', 'Katy Perry', '3:47'],
  ['CevxZvSJLk8', 'Roar', 'Katy Perry', '3:42'],
  ['lWA2pjMjpBs', 'Diamonds', 'Rihanna', '3:45'],
  ['CvBfHwUxHIk', 'Umbrella', 'Rihanna ft. Jay-Z', '4:36'],
  ['bESGLojNYSo', 'Poker Face', 'Lady Gaga', '3:56'],
  ['bo_efYhYU2A', 'Shallow', 'Lady Gaga, Bradley Cooper', '3:36'],
  ['eVTXPUF4Oz4', 'In The End', 'Linkin Park', '3:36'],
  ['kXYiU_JCYtU', 'Numb', 'Linkin Park', '3:07'],
  ['hTWKbfoikeg', 'Smells Like Teen Spirit', 'Nirvana', '5:01'],
  ['1w7OgIMMRc4', "Sweet Child O' Mine", "Guns N' Roses", '5:03'],
  ['lDK9QqIzhwk', "Livin' On A Prayer", 'Bon Jovi', '4:09'],
  ['1k8craCGpgs', "Don't Stop Believin'", 'Journey', '4:11'],
  ['fJ9rUzIMcZQ', 'Bohemian Rhapsody', 'Queen', '5:59'],
  ['BciS5krYL80', 'Hotel California', 'Eagles', '6:30'],
  ['v2AC41dglnM', 'Thunderstruck', 'AC/DC', '4:52'],
  ['W1LsRShUPtY', 'Old Time Rock & Roll', 'Bob Seger', '3:12'],
  ['BOTIIw76qiE', 'Paranoid', 'Black Sabbath', '2:48'],
  ['GCdwKhTtNNw', 'Sweater Weather', 'The Neighbourhood', '4:00'],
  ['XFkzRNyygfk', 'Creep', 'Radiohead', '3:58'],
  ['_Yhyp-_hX2s', 'Lose Yourself', 'Eminem', '5:26'],
  ['uelHwf8o7_U', 'Love The Way You Lie', 'Eminem ft. Rihanna', '4:23'],
  ['YVkUvmDQ3HY', 'Without Me', 'Eminem', '4:50'],
  ['XbGs_qK2PQA', 'Rap God', 'Eminem', '6:03'],
  ['5qm8PH4xAss', 'In Da Club', '50 Cent', '3:15'],
  ['_CL6n0FJZpk', 'Still D.R.E.', 'Dr. Dre ft. Snoop Dogg', '4:30'],
  ['tvTRZJ-4EyI', 'HUMBLE.', 'Kendrick Lamar', '2:57'],
  ['T6eK-2OQtew', 'Not Like Us', 'Kendrick Lamar', '4:34'],
  ['JQbjS0_ZfJ0', 'All The Stars', 'Kendrick Lamar, SZA', '3:55'],
  ['xpVfcZ0ZcFM', "God's Plan", 'Drake', '3:19'],
  ['uxpDa-c-4Mc', 'Hotline Bling', 'Drake', '4:27'],
  ['S-sJp1FfG7Q', 'Bad and Boujee', 'Migos ft. Lil Uzi Vert', '5:34'],
  ['6ONRf7h3Mdk', 'SICKO MODE', 'Travis Scott', '5:12'],
  ['Dst9gZkq1a8', 'goosebumps', 'Travis Scott', '4:03'],
  ['PsO6ZnUZI0g', 'Stronger', 'Kanye West', '5:11'],
  ['6vwNcNOTVzY', 'Gold Digger', 'Kanye West ft. Jamie Foxx', '3:27'],
  ['Co0tTeuUVhU', 'Heartless', 'Kanye West', '3:31'],
  ['LDZX4ooRsWs', 'Anaconda', 'Nicki Minaj', '4:20'],
  ['PEGccV-NOm8', 'Bodak Yellow', 'Cardi B', '3:43'],
  ['w2Ov5jzm3j8', 'Old Town Road', 'Lil Nas X ft. Billy Ray Cyrus', '2:37'],
  ['Umqb9KENgmk', 'Tum Hi Ho', 'Arijit Singh', '4:22'],
  ['284Ov7ysmfA', 'Channa Mereya', 'Arijit Singh', '4:49'],
  ['BddP6PYo2gs', 'Kesariya', 'Arijit Singh', '4:28'],
  ['ElZfdU54Cp8', 'Apna Bana Le', 'Arijit Singh', '4:21'],
  ['9MX-QejdVaQ', 'Chaiyya Chaiyya', 'Sukhwinder Singh', '6:50'],
  ['RlSRxyxFwXI', 'Aankhon Se Tune Kya Keh Diya', 'Kumar Sanu, Alka Yagnik', '4:00'],
  ['OGj3b6Gw1tI', 'Ore Mon Udashi', 'Arijit Singh', '4:15'],
];

export const FALLBACK_CATALOG: Track[] = FALLBACK_ROWS.map(([id, title, artist, duration_formatted]) => ({
  id,
  title,
  artist,
  duration_formatted,
  thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
}));

function normalizeText(value: string): string {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9\u0900-\u097f]+/g, ' ')
    .trim();
}

/** Small local search used only when the backend cannot be reached. */
export function fallbackSearch(query: string, limit = 30): Track[] {
  const q = normalizeText(query);
  if (!q) return [];
  const tokens = q.split(/\s+/).filter(Boolean);
  const scored: Array<{ track: Track; score: number }> = [];
  for (const track of FALLBACK_CATALOG) {
    const title = normalizeText(track.title);
    const artist = normalizeText(track.artist);
    const haystack = `${title} ${artist}`;
    let score = 0;
    if (title === q) score += 100;
    if (haystack.includes(q)) score += 40;
    for (const token of tokens) {
      if (title.startsWith(token)) score += 18;
      else if (title.includes(token)) score += 10;
      if (artist.includes(token)) score += 8;
    }
    if (score > 0) scored.push({ track, score });
  }
  return scored
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((entry) => entry.track);
}
