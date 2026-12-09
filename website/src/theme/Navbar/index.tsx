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
