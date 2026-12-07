/** Dev only (/cardart.html): the share card art export, without the rest of the game. */
import { createRoot } from 'react-dom/client';
import { CardArt } from './CardArt';

createRoot(document.getElementById('root')!).render(<CardArt />);
