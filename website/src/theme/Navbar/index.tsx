import React, {useEffect, useRef} from 'react';
import {useNavbarMobileSidebar} from '@docusaurus/theme-common/internal';
import NavbarLayout from '@theme/Navbar/Layout';
import {useChinese} from '@site/src/components/DocsBlocks';
import Brand from './Brand';
import CommandPalette from './CommandPalette';
import LanguageSwitch from './LanguageSwitch';
import ThemeToggle from './ThemeToggle';
import styles from './Navbar.module.css';

export default function Navbar() {
  const chinese = useChinese();
  const {disabled, shown, toggle} = useNavbarMobileSidebar();
  const menuButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!shown) return;

    function closeOnEscape(event: KeyboardEvent) {
      // Leave Escape to the native search dialog while it is modal.
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog:modal')) return;
      event.preventDefault();
      toggle();
      menuButton.current?.focus({preventScroll: true});
    }

    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [shown, toggle]);

  return (
    <NavbarLayout>
      <div className={styles.bar}>
        <Brand />
        <div className={styles.controls}>
          <CommandPalette />
          <div className={styles.desktopLanguage}><LanguageSwitch /></div>
          <ThemeToggle />
          <a className={styles.circle} href="https://github.com/onsager-ai/agent-workbench"
            aria-label="GitHub" title="GitHub" target="_blank" rel="noreferrer">
            <svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true">
              <path d="M12 .9a11.1 11.1 0 0 0-3.51 21.63c.55.1.76-.24.76-.54v-2.1c-3.1.68-3.76-1.32-3.76-1.32-.5-1.3-1.24-1.65-1.24-1.65-1.02-.7.08-.69.08-.69 1.12.08 1.71 1.15 1.71 1.15 1 .1.3 1.95 3.15 1.43.1-.72.39-1.2.7-1.48-2.48-.28-5.1-1.24-5.1-5.52 0-1.22.44-2.22 1.15-3-.12-.28-.5-1.42.11-2.96 0 0 .94-.3 3.05 1.15a10.6 10.6 0 0 1 5.55 0c2.12-1.45 3.05-1.15 3.05-1.15.61 1.54.23 2.68.12 2.96.71.78 1.14 1.78 1.14 3 0 4.29-2.62 5.23-5.12 5.51.4.34.75 1 .75 2.02v3c0 .3.2.65.77.54A11.1 11.1 0 0 0 12 .9Z" />
            </svg>
          </a>
          {!disabled && (
            <button ref={menuButton} className={styles.circle + ' ' + styles.menu} type="button"
              aria-label={chinese ? '文档菜单' : 'Docs menu'}
              aria-expanded={shown} onClick={toggle}>
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
                <path d="M4 6h16M4 12h16M4 18h16" />
              </svg>
            </button>
          )}
        </div>
      </div>
    </NavbarLayout>
  );
}
