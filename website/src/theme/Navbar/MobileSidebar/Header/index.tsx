import React from 'react';
import {useNavbarMobileSidebar} from '@docusaurus/theme-common/internal';
import {useChinese} from '@site/src/components/DocsBlocks';
import IconClose from '@theme/Icon/Close';
import Brand from '../../Brand';
import LanguageSwitch from '../../LanguageSwitch';
import ThemeToggle from '../../ThemeToggle';
import styles from '../../Navbar.module.css';

export default function MobileSidebarHeader() {
  const chinese = useChinese();
  const mobile = useNavbarMobileSidebar();

  return (
    <>
      <div className={'navbar-sidebar__brand ' + styles.drawerHeader}>
        <Brand />
        <div className={styles.controls}>
          <ThemeToggle />
          <button className={styles.circle} type="button"
            aria-label={chinese ? '关闭导航菜单' : 'Close navigation menu'}
            onClick={mobile.toggle}>
            <IconClose width={16} height={16} strokeWidth={1.5} aria-hidden="true" />
          </button>
        </div>
      </div>
      <div className={styles.drawerLanguage}><LanguageSwitch /></div>
    </>
  );
}
