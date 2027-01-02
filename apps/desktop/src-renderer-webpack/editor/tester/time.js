// Imported before everything else, as scratch-vm keeps references to the clock.
import {installVirtualTime} from './virtual-time.mjs';

export default installVirtualTime(window);
