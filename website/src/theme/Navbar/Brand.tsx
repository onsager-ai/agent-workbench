import React from 'react';
import Link from '@docusaurus/Link';
import useBaseUrl from '@docusaurus/useBaseUrl';
import styles from './Navbar.module.css';

export default function Brand() {
  const home = useBaseUrl('/docs/overview');

  return (
    <Link className={styles.brand} to={home}>
      <svg className={styles.mark} viewBox="0 0 32 32" fill="currentColor" aria-hidden="true">
        <rect x="11" y="11" width="10" height="10" />
        <rect x="2" y="26" width="4" height="4" />
        <rect x="14" y="26" width="4" height="4" />
        <rect x="26" y="26" width="4" height="4" />
      </svg>
      <span>Agent Workbench</span>
    </Link>
  );
}
