import React from 'react';
import {useColorMode} from '@docusaurus/theme-common';
import {useChinese} from '@site/src/components/DocsBlocks';
import styles from './Navbar.module.css';

export default function ThemeToggle() {
  const chinese = useChinese();
  const {colorMode, setColorMode} = useColorMode();
  const dark = colorMode === 'dark';

  return (
    <button className={styles.circle} type="button"
      aria-label={chinese ? '切换深浅外观' : 'Toggle theme'}
      aria-pressed={dark} onClick={() => setColorMode(dark ? 'light' : 'dark')}>
      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
        {dark
          ? <><circle cx="12" cy="12" r="4" /><path d="M12 2v3m0 14v3M2 12h3m14 0h3M5 5l2 2m10 10 2 2M5 19l2-2M17 7l2-2" /></>
          : <path d="M20.5 15A8.8 8.8 0 0 1 9 3.5 8.8 8.8 0 1 0 20.5 15Z" />}
      </svg>
    </button>
  );
}
