/* @refresh reload */
import { render } from 'solid-js/web';
import '@fontsource-variable/manrope';
import './styles/index.css';
import App from './App';

const root = document.getElementById('root');
if (!root) throw new Error('SongBuddy could not find its root element.');

render(() => <App />, root);
