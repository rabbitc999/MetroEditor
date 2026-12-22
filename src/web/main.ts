import './style.css';
import { initMap } from './map';
import { buildSkeleton, initUI } from './ui';

buildSkeleton();
initMap(document.getElementById('map')!);
initUI();
