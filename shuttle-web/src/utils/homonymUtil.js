// 동명이인 식별 및 전화번호 뒷자리(4자리) 표시 공용 헬퍼

export const extractPhoneLast4 = (st) => {
  if (!st) return '';
  if (st.phoneLast4 && /^\d{4}$/.test(String(st.phoneLast4).trim())) {
    return String(st.phoneLast4).trim();
  }
  const candidates = [
    st.parentPhone,
    st.phone,
    st.parentUser?.phone,
    st.raw?.['부모연락처'],
    st.raw?.['보호자연락처'],
    st.raw?.['보호자 연락처'],
    st.raw?.['학부모연락처'],
    st.raw?.['보호자1 연락처'],
    st.raw?.['학부모전화번호'],
    st.raw?.['전화번호'],
    st.raw?.['연락처'],
    st.raw?.['비상연락처'],
  ];
  for (const rawVal of candidates) {
    if (!rawVal) continue;
    const digits = String(rawVal).replace(/\D/g, '');
    if (digits.length >= 4) {
      return digits.slice(-4);
    }
  }
  return '';
};

export const getBaseStudentName = (st) => {
  if (!st) return '';
  const rawName = String(st.realName || st.name || '').trim();
  if (!rawName) return '';
  // 기존에 adminDisplayName 등에 붙은 전화번호 괄호 접미사 제거하여 순수 이름으로 비교
  return rawName.replace(/\s*\([0-9*\-\s]{4,}\)\s*$/, '').trim();
};

export const getHomonymInfo = (st, allStudents = []) => {
  if (!st) return null;
  const baseName = getBaseStudentName(st);
  if (!baseName) return null;

  const list = Array.isArray(allStudents) ? allStudents : [];
  const sameNameStudents = list.filter((s) => s && getBaseStudentName(s) === baseName);
  const isHomonym = sameNameStudents.length > 1 || Boolean(st.isHomonym);
  if (!isHomonym) return null;

  const getStClass = (s) =>
    String(s.className || s.raw?.['반명'] || s.raw?.['반'] || s.raw?.['학급'] || '').trim();
  const getStParent = (s) =>
    String(
      s.parentName ||
        s.raw?.['보호자 성함'] ||
        s.raw?.['학부모 성함'] ||
        s.raw?.['학부모명'] ||
        s.raw?.['보호자1 성함'] ||
        s.raw?.['보호자성함'] ||
        ''
    ).trim();
  const getStPhone = (s) =>
    String(
      s.parentPhone ||
        s.phone ||
        s.parentUser?.phone ||
        s.raw?.['부모연락처'] ||
        s.raw?.['보호자연락처'] ||
        s.raw?.['보호자 연락처'] ||
        s.raw?.['학부모연락처'] ||
        s.raw?.['전화번호'] ||
        s.raw?.['연락처'] ||
        ''
    ).trim();

  const myClass = getStClass(st);
  const myParent = getStParent(st);
  const myPhone = getStPhone(st);
  const phoneLast4 = extractPhoneLast4(st);
  const phoneSuffix = phoneLast4 ? `(${phoneLast4})` : '';
  const displayName = phoneLast4 ? `${baseName} (${phoneLast4})` : baseName;

  // 1. 다른 반이면 -> 반명 표기
  const hasDiffClass = sameNameStudents.some((s) => s.id !== st.id && getStClass(s) !== myClass);
  if (hasDiffClass) {
    return {
      isHomonym: true,
      level: 'CLASS',
      label: myClass || '반 미지정',
      subLabel: null,
      parentName: myParent,
      phone: myPhone,
      phoneLast4,
      phoneSuffix,
      baseName,
      displayName,
      className: myClass,
    };
  }

  // 2. 반이 같다면 -> 부모님 성함 표기
  const hasDiffParent = sameNameStudents.some((s) => s.id !== st.id && getStParent(s) !== myParent);
  if (hasDiffParent) {
    return {
      isHomonym: true,
      level: 'PARENT',
      label: myParent ? `부모: ${myParent}` : (myClass || '보호자 미지정'),
      subLabel: null,
      parentName: myParent,
      phone: myPhone,
      phoneLast4,
      phoneSuffix,
      baseName,
      displayName,
      className: myClass,
    };
  }

  // 3. 성함도 같다면 -> 전화번호 표기
  return {
    isHomonym: true,
    level: 'PHONE',
    label: myParent ? `부모: ${myParent}` : (myClass || '동명이인'),
    subLabel: myPhone ? `전화번호: ${myPhone}` : '전화번호 미등록',
    parentName: myParent,
    phone: myPhone,
    phoneLast4,
    phoneSuffix,
    baseName,
    displayName,
    className: myClass,
  };
};

export const formatStudentName = (st, allStudents = []) => {
  if (!st) return '';
  const homonym = getHomonymInfo(st, allStudents);
  if (homonym?.isHomonym && homonym.phoneLast4) {
    return `${homonym.baseName} (${homonym.phoneLast4})`;
  }
  return getBaseStudentName(st) || st.name || '';
};
