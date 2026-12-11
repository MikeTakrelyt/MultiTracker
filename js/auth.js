import {
  GoogleAuthProvider,
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signOut,
  updateProfile
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import {
  doc,
  getDoc,
  onSnapshot,
  serverTimestamp,
  setDoc,
  updateDoc
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';
import { ADMIN_EMAIL, COLLECTIONS, auth, db } from './firebase-config.js?v=20261211f';

export function mapAuthError(err) {
  const code = err?.code || '';
  switch (code) {
    case 'auth/invalid-email':
      return 'Bitte eine gültige E-Mail-Adresse eingeben.';
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'E-Mail oder Passwort ist falsch.';
    case 'auth/email-already-in-use':
      return 'Diese E-Mail-Adresse ist bereits registriert. Bitte melde dich an.';
    case 'auth/weak-password':
      return 'Das Passwort muss mindestens 6 Zeichen lang sein.';
    case 'auth/too-many-requests':
      return 'Zu viele Versuche. Bitte warte einen Moment und versuche es erneut.';
    case 'auth/popup-closed-by-user':
      return 'Google-Anmeldung wurde abgebrochen.';
    case 'auth/unauthorized-domain':
      return `Diese Domain (${window.location.hostname}) ist in Firebase noch nicht unter „Authorized domains“ freigegeben.`;
    case 'auth/operation-not-allowed':
      return 'Diese Anmeldemethode ist in Firebase Authentication noch nicht aktiviert.';
    case 'auth/network-request-failed':
      return 'Netzwerkfehler bei der Anmeldung. Bitte Internetverbindung prüfen.';
    default:
      return err?.message || 'Anmeldung fehlgeschlagen.';
  }
}

/**
 * Manages Firebase Authentication, member profile provisioning in `mt_users`,
 * and real-time approval status updates.
 */
export class AuthService {
  constructor() {
    this._unsubProfile = null;
    this._currentState = {
      status: 'loading', // 'loading' | 'signed_out' | 'pending' | 'rejected' | 'approved'
      user: null,
      profile: null,
      isAdmin: false,
      isBootstrapAdmin: false,
      rulesSetupNeeded: false,
      error: null
    };
  }

  get state() {
    return this._currentState;
  }

  _clearProfileListener() {
    if (this._unsubProfile) {
      this._unsubProfile();
      this._unsubProfile = null;
    }
  }

  /**
   * Subscribes to authentication and member approval state changes.
   * @param {(state: object) => void} callback
   * @returns {() => void}
   */
  subscribe(callback) {
    const emit = (next) => {
      this._currentState = next;
      callback(next);
    };

    const unsubAuth = onAuthStateChanged(auth, async (user) => {
      this._clearProfileListener();

      if (!user) {
        emit({
          status: 'signed_out',
          user: null,
          profile: null,
          isAdmin: false,
          isBootstrapAdmin: false,
          rulesSetupNeeded: false,
          error: null
        });
        return;
      }

      const isBootstrapAdmin =
        (user.email || '').toLowerCase() === ADMIN_EMAIL && Boolean(user.emailVerified);

      await this._syncUserProfileAndListen(user, isBootstrapAdmin, emit);
    });

    return () => {
      this._clearProfileListener();
      unsubAuth();
    };
  }

  async _syncUserProfileAndListen(user, isBootstrapAdmin, emit) {
    const userRef = doc(db, COLLECTIONS.USERS, user.uid);
    const displayName = (user.displayName || user.email?.split('@')[0] || 'Bandmitglied').slice(0, 80);

    try {
      const snap = await getDoc(userRef);
      if (!snap.exists()) {
        await setDoc(userRef, {
          email: user.email || '',
          displayName,
          status: isBootstrapAdmin ? 'approved' : 'pending',
          role: isBootstrapAdmin ? 'admin' : 'member',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp()
        });
      } else if (
        isBootstrapAdmin &&
        (snap.data().status !== 'approved' || snap.data().role !== 'admin')
      ) {
        await updateDoc(userRef, {
          status: 'approved',
          role: 'admin',
          updatedAt: serverTimestamp()
        });
      }
    } catch (err) {
      const isPerm = err?.code === 'permission-denied';
      if (isBootstrapAdmin && isPerm) {
        emit({
          status: 'approved',
          user,
          profile: { email: user.email, displayName, status: 'approved', role: 'admin' },
          isAdmin: true,
          isBootstrapAdmin: true,
          rulesSetupNeeded: true,
          error: null
        });
        return;
      }
      emit({
        status: 'pending',
        user,
        profile: null,
        isAdmin: false,
        isBootstrapAdmin,
        rulesSetupNeeded: isPerm,
        error: isPerm
          ? 'Firestore-Sicherheitsregeln für mt_users sind noch nicht aktiv.'
          : err?.message || 'Profil konnte nicht geladen werden.'
      });
      return;
    }

    this._unsubProfile = onSnapshot(
      userRef,
      (snap) => {
        const data = snap.exists() ? snap.data() : null;
        const isAdmin = isBootstrapAdmin || (data?.role === 'admin' && data?.status === 'approved');
        const effectiveStatus = isBootstrapAdmin
          ? 'approved'
          : data?.status === 'approved'
            ? 'approved'
            : data?.status === 'rejected'
              ? 'rejected'
              : 'pending';

        emit({
          status: effectiveStatus,
          user,
          profile: data,
          isAdmin,
          isBootstrapAdmin,
          rulesSetupNeeded: false,
          error: null
        });
      },
      (err) => {
        const isPerm = err?.code === 'permission-denied';
        emit({
          status: isBootstrapAdmin ? 'approved' : 'pending',
          user,
          profile: null,
          isAdmin: isBootstrapAdmin,
          isBootstrapAdmin,
          rulesSetupNeeded: isPerm,
          error: isPerm
            ? 'Firestore-Sicherheitsregeln für mt_users sind noch nicht aktiv.'
            : err?.message || 'Fehler beim Abrufen des Nutzerstatus.'
        });
      }
    );
  }

  async signInEmail(email, password) {
    try {
      return await signInWithEmailAndPassword(auth, email.trim(), password);
    } catch (err) {
      throw new Error(mapAuthError(err));
    }
  }

  async registerEmail(email, password, displayName) {
    try {
      const cred = await createUserWithEmailAndPassword(auth, email.trim(), password);
      const cleanName = (displayName || '').trim().slice(0, 80);
      if (cleanName) {
        await updateProfile(cred.user, { displayName: cleanName });
      }
      try {
        await sendEmailVerification(cred.user);
      } catch {
        // Verification email best-effort; user can resend from pending view.
      }
      return cred;
    } catch (err) {
      throw new Error(mapAuthError(err));
    }
  }

  async signInGoogle() {
    try {
      const provider = new GoogleAuthProvider();
      return await signInWithPopup(auth, provider);
    } catch (err) {
      throw new Error(mapAuthError(err));
    }
  }

  async resetPassword(email) {
    try {
      await sendPasswordResetEmail(auth, email.trim());
    } catch (err) {
      throw new Error(mapAuthError(err));
    }
  }

  async resendVerification() {
    if (!auth.currentUser) return;
    try {
      await sendEmailVerification(auth.currentUser);
    } catch (err) {
      throw new Error(mapAuthError(err));
    }
  }

  async reloadCurrentUser() {
    if (!auth.currentUser) return null;
    await auth.currentUser.reload();
    return auth.currentUser;
  }

  async logout() {
    this._clearProfileListener();
    await signOut(auth);
  }
}
