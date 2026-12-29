import type { TransitMode } from '../types';

export interface LocalizedText {
  en: string;
  id: string;
}

export type TutorialSectionId = 'modes' | 'payment' | 'mikrotrans' | 'directions';

export interface TutorialModeRow {
  mode: Exclude<TransitMode, 'walk' | 'ojol_moto' | 'ojol_car'>;
  color: string;
  name: LocalizedText;
  coverage: LocalizedText;
  boarding: LocalizedText;
  typicalWait: LocalizedText;
}

export interface TutorialPaymentMethod {
  id: string;
  name: string;
  issuer: LocalizedText;
  acceptedOn: LocalizedText;
  note: LocalizedText;
}

export interface TutorialTipItem {
  id: string;
  title: LocalizedText;
  body: LocalizedText;
}

export interface TutorialCard {
  id: TutorialSectionId;
  title: LocalizedText;
  summary: LocalizedText;
  tips: TutorialTipItem[];
}

export const TUTORIAL_SECTION_ORDER: readonly TutorialSectionId[] = [
  'modes',
  'payment',
  'mikrotrans',
  'directions',
] as const;

export const TUTORIAL_MODE_ROWS: TutorialModeRow[] = [
  {
    mode: 'mrt',
    color: '#1D2530',
    name: {
      en: 'MRT Jakarta',
      id: 'MRT Jakarta',
    },
    coverage: {
      en: 'North-South rail spine (Lebak Bulus to Bundaran HI)',
      id: 'Koridor rel Utara-Selatan (Lebak Bulus ke Bundaran HI)',
    },
    boarding: {
      en: 'Station fare gates, tap in and tap out',
      id: 'Gate stasiun, tap masuk dan tap keluar',
    },
    typicalWait: {
      en: '5 to 10 min',
      id: '5 sampai 10 mnt',
    },
  },
  {
    mode: 'lrt',
    color: '#C83E37',
    name: {
      en: 'LRT Jakarta / Jabodebek',
      id: 'LRT Jakarta / Jabodebek',
    },
    coverage: {
      en: 'Elevated rail in North-East (Kelapa Gading) and Dukuh Atas to Cawang',
      id: 'Rel layang Utara-Timur (Kelapa Gading) serta Dukuh Atas ke Cawang',
    },
    boarding: {
      en: 'Elevated concourse gates, tap in and tap out',
      id: 'Gate peron layang, tap masuk dan tap keluar',
    },
    typicalWait: {
      en: '6 to 15 min',
      id: '6 sampai 15 mnt',
    },
  },
  {
    mode: 'krl',
    color: '#D13438',
    name: {
      en: 'KRL Commuter Line',
      id: 'KRL Commuter Line',
    },
    coverage: {
      en: 'Regional rail crossing Central, West, South, East, and Kota Tua',
      id: 'Kereta lintas Jakarta Pusat, Barat, Selatan, Timur, dan Kota Tua',
    },
    boarding: {
      en: 'Station gates; check overhead destination display before going down',
      id: 'Gate stasiun; cek papan tujuan di atas sebelum turun ke peron',
    },
    typicalWait: {
      en: '6 to 20 min',
      id: '6 sampai 20 mnt',
    },
  },
  {
    mode: 'tj',
    color: '#0B63B6',
    name: {
      en: 'TransJakarta (BRT & feeders)',
      id: 'TransJakarta (BRT & feeder)',
    },
    coverage: {
      en: 'Dedicated bus lanes across Jakarta plus 24-hour night corridors',
      id: 'Jalur khusus bus lintas Jakarta serta koridor malam 24 jam',
    },
    boarding: {
      en: 'BRT shelters use turnstiles; non-BRT street buses tap on board',
      id: 'Halte BRT pakai gate; bus non-BRT tap di dalam armada',
    },
    typicalWait: {
      en: '5 to 15 min (traffic affects feeders)',
      id: '5 sampai 15 mnt (feeder ikut macet)',
    },
  },
  {
    mode: 'mikrotrans',
    color: '#D97706',
    name: {
      en: 'Mikrotrans (JakLingko)',
      id: 'Mikrotrans (JakLingko)',
    },
    coverage: {
      en: 'Small air-conditioned vans on one-way neighborhood road loops',
      id: 'Angkot AC berjalur loop satu arah masuk ke jalan lingkungan',
    },
    boarding: {
      en: 'Hail from the curb along the route side; tap card inside the van',
      id: 'Stop dari trotoar sesuai sisi jalur; tap kartu di dalam armada',
    },
    typicalWait: {
      en: '8 to 22 min (varies with road traffic)',
      id: '8 sampai 22 mnt (tergantung kondisi jalan)',
    },
  },
];

export const TUTORIAL_PAYMENT_METHODS: TutorialPaymentMethod[] = [
  {
    id: 'emoney',
    name: 'e-Money',
    issuer: { en: 'Bank Mandiri', id: 'Bank Mandiri' },
    acceptedOn: {
      en: 'MRT, LRT, KRL, TransJakarta, Mikrotrans',
      id: 'MRT, LRT, KRL, TransJakarta, Mikrotrans',
    },
    note: {
      en: 'Top up via banking app (NFC) or convenience store.',
      id: 'Isi saldo lewat aplikasi bank (NFC) atau minimarket.',
    },
  },
  {
    id: 'flazz',
    name: 'Flazz',
    issuer: { en: 'BCA', id: 'BCA' },
    acceptedOn: {
      en: 'MRT, LRT, KRL, TransJakarta, Mikrotrans',
      id: 'MRT, LRT, KRL, TransJakarta, Mikrotrans',
    },
    note: {
      en: 'Keep at least Rp15,000 on hand for rail transfers.',
      id: 'Sisakan minimal Rp15.000 jika lanjut naik kereta.',
    },
  },
  {
    id: 'tapcash',
    name: 'TapCash',
    issuer: { en: 'BNI', id: 'BNI' },
    acceptedOn: {
      en: 'MRT, LRT, KRL, TransJakarta, Mikrotrans',
      id: 'MRT, LRT, KRL, TransJakarta, Mikrotrans',
    },
    note: {
      en: 'Works across integrated gates. Tap both in and out.',
      id: 'Bisa di semua gate terintegrasi. Wajib tap masuk dan keluar.',
    },
  },
  {
    id: 'brizzi',
    name: 'Brizzi',
    issuer: { en: 'BRI', id: 'BRI' },
    acceptedOn: {
      en: 'MRT, LRT, KRL, TransJakarta, Mikrotrans',
      id: 'MRT, LRT, KRL, TransJakarta, Mikrotrans',
    },
    note: {
      en: 'Accepted at all core rail and TransJakarta readers.',
      id: 'Diterima di seluruh pembaca kartu kereta dan TransJakarta.',
    },
  },
  {
    id: 'jaklingko',
    name: 'JakLingko',
    issuer: { en: 'City transit card (Bank DKI / partner banks)', id: 'Kartu integrasi kota (Bank DKI / bank mitra)' },
    acceptedOn: {
      en: 'Mikrotrans, TransJakarta, MRT, LRT, KRL',
      id: 'Mikrotrans, TransJakarta, MRT, LRT, KRL',
    },
    note: {
      en: 'Required tap for JakLingko integrated fares and Rp0 Mikrotrans trips.',
      id: 'Tap untuk tarif integrasi JakLingko dan Mikrotrans Rp0 sesuai ketentuan aktif.',
    },
  },
  {
    id: 'qris',
    name: 'QRIS & transit apps',
    issuer: { en: 'Bank e-wallets, MRT-J, TJ:Jakarta, C-Access', id: 'E-wallet bank, MRT-J, TJ:Jakarta, C-Access' },
    acceptedOn: {
      en: 'Selected MRT, TransJakarta, and LRT QR gates',
      id: 'Gate QR tertentu di MRT, TransJakarta, dan LRT',
    },
    note: {
      en: 'Carry one physical card as backup when a gate lacks QR or signal drops.',
      id: 'Tetap bawa satu kartu fisik sebagai cadangan saat gate tanpa QR atau sinyal lemah.',
    },
  },
];

export const TUTORIAL_CARDS: TutorialCard[] = [
  {
    id: 'modes',
    title: {
      en: 'Know each transit mode',
      id: 'Kenali tiap moda',
    },
    summary: {
      en: 'Rail lines avoid traffic jams. TransJakarta covers main avenues. Mikrotrans fills neighborhood gaps on one-way loops.',
      id: 'Jalur kereta bebas macet. TransJakarta menjangkau jalan protokol. Mikrotrans masuk ke jalan lingkungan lewat loop satu arah.',
    },
    tips: [
      {
        id: 'rail-first',
        title: {
          en: 'Use rail for long cross-town legs',
          id: 'Pilih kereta untuk jarak jauh',
        },
        body: {
          en: 'MRT, LRT, and KRL stay predictable during rain and rush hour. Expect a short walk or feeder at either end.',
          id: 'MRT, LRT, dan KRL paling stabil saat hujan dan jam sibuk. Siapkan jalan kaki pendek atau feeder di awal dan akhir.',
        },
      },
      {
        id: 'ojol-bridge',
        title: {
          en: 'Bridge dead zones with Gojek or Grab',
          id: 'Tutup jarak jauh pakai ojol',
        },
        body: {
          en: 'When the nearest station is past your walk limit, a short GoRide or GoCar leg to an interchange beats waiting in traffic all the way.',
          id: 'Saat stasiun terdekat melewati batas jalan kaki, naik GoRide atau GoCar pendek ke simpul transit sering lebih cepat daripada macet sepanjang jalan.',
        },
      },
      {
        id: 'night-service',
        title: {
          en: 'Check late-night corridors',
          id: 'Cek koridor malam',
        },
        body: {
          en: 'Rail stops before midnight. Main TransJakarta routes such as Corridor 1 and Corridor 9 keep running overnight.',
          id: 'Kereta berhenti sebelum tengah malam. Koridor utama TransJakarta seperti Koridor 1 dan 9 tetap beroperasi 24 jam.',
        },
      },
    ],
  },
  {
    id: 'payment',
    title: {
      en: 'Pay with one card tap',
      id: 'Bayar cukup satu kartu',
    },
    summary: {
      en: 'Keep one prepaid bank card or JakLingko card ready. Cash is not used at MRT, LRT, KRL, BRT, or Mikrotrans gates.',
      id: 'Siapkan satu kartu uang elektronik bank atau JakLingko. Uang tunai tidak dipakai di gate MRT, LRT, KRL, BRT, maupun Mikrotrans.',
    },
    tips: [
      {
        id: 'tap-both',
        title: {
          en: 'Tap in and tap out every time',
          id: 'Selalu tap masuk dan tap keluar',
        },
        body: {
          en: 'Hold your card flat on the reader for one second when entering and exiting. Missing a tap-out can lock the card until reset.',
          id: 'Tempel kartu rata di pembaca selama satu detik saat masuk dan keluar. Lupa tap keluar bisa mengunci kartu sampai direset petugas.',
        },
      },
      {
        id: 'min-balance',
        title: {
          en: 'Keep spare balance before peak hours',
          id: 'Isi saldo sebelum jam sibuk',
        },
        body: {
          en: 'Check balance before entering the queue. KRL and MRT gates reject low balances even when your short ride costs less.',
          id: 'Cek saldo sebelum antre. Gate KRL dan MRT menolak kartu di bawah batas minimum meski tarif jarak dekat lebih murah.',
        },
      },
      {
        id: 'mikrotrans-tap',
        title: {
          en: 'Still tap on Rp0 Mikrotrans rides',
          id: 'Tetap tap walau Mikrotrans Rp0',
        },
        body: {
          en: 'JakLingko-integrated Mikrotrans rides charge Rp0 under current city policy, yet you must tap in and out on the van reader.',
          id: 'Mikrotrans terintegrasi JakLingko bertarif Rp0 sesuai ketentuan aktif, tapi kamu tetap wajib tap masuk dan keluar di mesin mobil.',
        },
      },
    ],
  },
  {
    id: 'mikrotrans',
    title: {
      en: 'Flag and exit Mikrotrans safely',
      id: 'Stop dan turun Mikrotrans aman',
    },
    summary: {
      en: 'Mikrotrans vans run along closed road loops. You do not need to hunt down a tiny bus pole.',
      id: 'Mikrotrans berputar mengikuti loop satu arah. Kamu tidak perlu bingung mencari tiang halte kecil.',
    },
    tips: [
      {
        id: 'read-code',
        title: {
          en: 'Check the JAK code on the windshield',
          id: 'Lihat kode JAK di kaca depan',
        },
        body: {
          en: 'Match the route number (for example JAK.31 or JAK.43) and verify the loop arrow on DipJKT before waving.',
          id: 'Cocokkan nomor rute (misal JAK.31 atau JAK.43) dan cek panah arah loop di DipJKT sebelum melambaikan tangan.',
        },
      },
      {
        id: 'hail-curb',
        title: {
          en: 'Stand on the curb on the loop side',
          id: 'Tunggu di trotoar sisi jalur',
        },
        body: {
          en: 'Hold your hand out clearly as the van approaches. Wait until the van stops completely before stepping in.',
          id: 'Angkat tangan dengan jelas saat armada mendekat. Tunggu mobil benar-benar berhenti sebelum melangkah naik.',
        },
      },
      {
        id: 'exit-early',
        title: {
          en: 'Call out before your stop',
          id: 'Beri tahu sopir sebelum titik turun',
        },
        body: {
          en: 'Say "Kiri, Pak" (left side) about 50 meters ahead so the driver can pull over safely without braking hard.',
          id: 'Ucapkan "Kiri, Pak" sekitar 50 meter sebelum tujuan agar sopir bisa menepi pelan tanpa ngerem mendadak.',
        },
      },
    ],
  },
  {
    id: 'directions',
    title: {
      en: 'Avoid the wrong platform or lane',
      id: 'Jangan salah peron atau sisi jalan',
    },
    summary: {
      en: 'Many Jakarta avenues run one-way and several lines share colors. Check the final terminus name before you tap through.',
      id: 'Banyak jalan Jakarta searah dan beberapa jalur memakai warna mirip. Selalu cek nama stasiun akhir sebelum tap masuk.',
    },
    tips: [
      {
        id: 'terminus-sign',
        title: {
          en: 'Read the end station, not only the color',
          id: 'Baca stasiun akhir, bukan warna saja',
        },
        body: {
          en: 'On MRT, verify Bundaran HI vs Lebak Bulus before descending. On KRL, check both line color and final destination board.',
          id: 'Di MRT, pastikan arah Bundaran HI atau Lebak Bulus sebelum turun peron. Di KRL, cek warna jalur sekaligus papan tujuan akhir.',
        },
      },
      {
        id: 'one-way-arrows',
        title: {
          en: 'Follow one-way road arrows on the map',
          id: 'Ikuti panah searah di peta',
        },
        body: {
          en: 'Waiting across a divided avenue often sends you in the opposite loop direction. Match the amber arrow on DipJKT to traffic flow.',
          id: 'Menunggu di seberang jalan terpisah bisa membawa kamu ke arah kebalikan. Cocokkan panah oranye di DipJKT dengan arus kendaraan.',
        },
      },
      {
        id: 'brt-gates',
        title: {
          en: 'Watch TransJakarta platform doors',
          id: 'Perhatikan pintu halte TransJakarta',
        },
        body: {
          en: 'Large shelters split corridors across multiple numbered gates. Confirm the corridor number displayed above the glass door before queuing.',
          id: 'Halte besar membagi beberapa koridor di pintu bernomor berbeda. Cek nomor koridor di layar atas pintu sebelum ikut antre.',
        },
      },
    ],
  },
];
