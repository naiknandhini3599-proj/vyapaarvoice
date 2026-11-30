export interface ProductImageLibraryItem {
  id: string;
  label: string;
  category: string;
  imageUrl: string;
  keywords: string[];
}

export const PRODUCT_IMAGE_LIBRARY: ProductImageLibraryItem[] = [
  {
    id: 'rice',
    label: 'Basmati & Rice Sack',
    category: 'Grains & Staples',
    imageUrl: '/product-library/rice.svg',
    keywords: ['rice', 'basmati', 'chawal', 'sona masoori', 'kolam', 'poha', 'paddy', 'grain'],
  },
  {
    id: 'wheat-atta',
    label: 'Wheat Flour & Atta',
    category: 'Grains & Staples',
    imageUrl: '/product-library/wheat-atta.svg',
    keywords: ['atta', 'flour', 'wheat', 'maida', 'besan', 'suji', 'rava', 'ashirvaad', 'chakki', 'roti'],
  },
  {
    id: 'pulses-dal',
    label: 'Toor Dal & Pulses',
    category: 'Grains & Staples',
    imageUrl: '/product-library/pulses-dal.svg',
    keywords: ['dal', 'toor', 'moong', 'masoor', 'chana', 'urad', 'rajma', 'pulses', 'lentil', 'kabuli'],
  },
  {
    id: 'cooking-oil',
    label: 'Cooking Oil & Ghee',
    category: 'Oils & Ghee',
    imageUrl: '/product-library/cooking-oil.svg',
    keywords: ['oil', 'tel', 'sunflower', 'groundnut', 'mustard', 'fortune', 'ghee', 'butter', 'vanaspati', 'olive'],
  },
  {
    id: 'sugar',
    label: 'Sugar, Salt & Sweeteners',
    category: 'Grains & Staples',
    imageUrl: '/product-library/sugar.svg',
    keywords: ['sugar', 'chini', 'jaggery', 'gur', 'salt', 'namak', 'tata salt', 'honey', 'sweet'],
  },
  {
    id: 'milk-dairy',
    label: 'Milk, Curd & Dairy',
    category: 'Dairy & Beverages',
    imageUrl: '/product-library/milk-dairy.svg',
    keywords: ['milk', 'doodh', 'dairy', 'paneer', 'curd', 'dahi', 'amul', 'cheese', 'lassi', 'butter', 'egg'],
  },
  {
    id: 'biscuits',
    label: 'Biscuits & Bakery',
    category: 'Snacks & Packaged',
    imageUrl: '/product-library/biscuits.svg',
    keywords: ['biscuit', 'cookie', 'parle', 'good day', 'marie', 'oreo', 'bread', 'toast', 'rusk', 'cake', 'bakery'],
  },
  {
    id: 'chips',
    label: 'Chips, Namkeen & Noodles',
    category: 'Snacks & Packaged',
    imageUrl: '/product-library/chips.svg',
    keywords: ['chips', 'lays', 'kurkure', 'namkeen', 'bhujia', 'maggi', 'noodle', 'pasta', 'snack', 'wafer'],
  },
  {
    id: 'tea-coffee',
    label: 'Tea Leaves & Coffee',
    category: 'Dairy & Beverages',
    imageUrl: '/product-library/tea-coffee.svg',
    keywords: ['tea', 'chai', 'coffee', 'nescafe', 'bru', 'taj mahal', 'tata tea', 'red label', 'matcha'],
  },
  {
    id: 'spices',
    label: 'Spices & Masala',
    category: 'Spices & Condiments',
    imageUrl: '/product-library/spices.svg',
    keywords: ['masala', 'spice', 'haldi', 'turmeric', 'mirch', 'chilli', 'jeera', 'cumin', 'coriander', 'garam', 'pickle', 'sauce', 'ketchup'],
  },
  {
    id: 'soap-care',
    label: 'Soap, Detergent & Personal Care',
    category: 'Personal & Home Care',
    imageUrl: '/product-library/soap-care.svg',
    keywords: ['soap', 'detergent', 'surf', 'rin', 'tide', 'vim', 'shampoo', 'toothpaste', 'colgate', 'harpic', 'cleaner', 'sanitizer'],
  },
  {
    id: 'beverages',
    label: 'Cold Drinks & Juices',
    category: 'Dairy & Beverages',
    imageUrl: '/product-library/beverages.svg',
    keywords: ['juice', 'soda', 'cola', 'pepsi', 'coke', 'frooti', 'maaza', 'water', 'bisleri', 'drink', 'beverage', 'bottle'],
  },
  {
    id: 'produce',
    label: 'Fresh Vegetables & Fruits',
    category: 'Fruits & Vegetables',
    imageUrl: '/product-library/produce.svg',
    keywords: ['vegetable', 'fruit', 'onion', 'potato', 'tomato', 'apple', 'banana', 'mango', 'sabzi', 'fresh', 'green'],
  },
  {
    id: 'pharmacy',
    label: 'Pharmacy & Wellness',
    category: 'Pharmacy & Medical',
    imageUrl: '/product-library/pharmacy.svg',
    keywords: ['medicine', 'tablet', 'syrup', 'bandage', 'pharmacy', 'capsule', 'paracetamol', 'pain', 'balm', 'first aid', 'vitamin'],
  },
  {
    id: 'hardware',
    label: 'Hardware & Electricals',
    category: 'Hardware & Electronics',
    imageUrl: '/product-library/hardware.svg',
    keywords: ['bulb', 'led', 'wire', 'battery', 'cable', 'charger', 'tool', 'hardware', 'paint', 'switch', 'tape', 'lamp'],
  },
  {
    id: 'general',
    label: 'General Store Pack',
    category: 'General Groceries',
    imageUrl: '/product-library/general.svg',
    keywords: ['kirana', 'general', 'grocery', 'pack', 'item', 'box', 'combo'],
  },
];

export function suggestLibraryProductImage(
  productName?: string,
  category?: string
): ProductImageLibraryItem {
  const cleanName = (productName || '').trim().toLowerCase();
  const cleanCategory = (category || '').trim().toLowerCase();
  const combined = `${cleanName} ${cleanCategory}`.trim();

  if (combined) {
    let bestItem: ProductImageLibraryItem | null = null;
    let bestScore = 0;

    for (const item of PRODUCT_IMAGE_LIBRARY) {
      let score = 0;
      for (const kw of item.keywords) {
        if (cleanName.includes(kw)) {
          score += kw.length >= 5 ? 5 : 4;
        } else if (cleanCategory.includes(kw)) {
          score += 2;
        }
      }
      if (cleanCategory && item.category.toLowerCase() === cleanCategory) {
        score += 3;
      }
      if (score > bestScore) {
        bestScore = score;
        bestItem = item;
      }
    }

    if (bestItem && bestScore > 0) {
      return bestItem;
    }
  }

  return PRODUCT_IMAGE_LIBRARY[PRODUCT_IMAGE_LIBRARY.length - 1];
}
